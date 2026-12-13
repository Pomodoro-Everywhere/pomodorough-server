package sharedcore

import (
	"context"
	_ "embed"
	"errors"
	"fmt"
	"slices"
	"sync"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
)

//go:embed pomodorough_core.wasm
var wasm []byte

const (
	maxOperationBytes      = 256
	maxInputBytes          = 16 << 20
	maxOutputBytes         = 16 << 20
	maxMemoryPages         = 4096 // 256 MiB per isolated invocation.
	maxConcurrentInstances = 4
)

var ErrInputTooLarge = errors.New("shared core input is too large")

// ErrClosed reports calls against a closed runtime. The message matches
// the historical string so existing log matchers keep working; callers
// must use errors.Is, never substring matching.
var ErrClosed = errors.New("shared core is closed")

var (
	defaultOnce sync.Once
	defaultCore *Core
	defaultErr  error
)

// Default returns the process-wide compiled shared core. Calls still use
// isolated module instances, so account memory is never shared.
func Default(ctx context.Context) (*Core, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	defaultOnce.Do(func() {
		defaultCore, defaultErr = New(context.Background())
	})
	return defaultCore, defaultErr
}

type Core struct {
	mu       sync.RWMutex
	runtime  wazero.Runtime
	compiled wazero.CompiledModule
	slots    chan struct{}
}

func New(ctx context.Context) (*Core, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	// wazero 1.12's amd64 compiler backend corrupted bytes in larger Rust/chrono
	// JSON responses in differential tests. The interpreter produced byte-exact
	// output and remains sandboxed; retain the regression coverage before
	// reconsidering the compiler backend on a later wazero release.
	config := wazero.NewRuntimeConfigInterpreter().
		WithMemoryLimitPages(maxMemoryPages).
		WithCloseOnContextDone(true)
	runtime := wazero.NewRuntimeWithConfig(ctx, config)
	compiled, err := runtime.CompileModule(ctx, wasm)
	if err != nil {
		runtime.Close(ctx)
		return nil, fmt.Errorf("compile shared core: %w", err)
	}
	if err := validateCompiledModule(compiled); err != nil {
		runtime.Close(ctx)
		return nil, err
	}
	return &Core{
		runtime:  runtime,
		compiled: compiled,
		slots:    make(chan struct{}, maxConcurrentInstances),
	}, nil
}

func validateCompiledModule(compiled wazero.CompiledModule) error {
	expected := map[string]struct {
		parameters []api.ValueType
		results    []api.ValueType
	}{
		"pomodorough_alloc": {
			parameters: []api.ValueType{api.ValueTypeI32},
			results:    []api.ValueType{api.ValueTypeI32},
		},
		"pomodorough_free_v2": {
			parameters: []api.ValueType{api.ValueTypeI32, api.ValueTypeI32},
			results:    []api.ValueType{api.ValueTypeI32},
		},
		"pomodorough_dispatch": {
			parameters: []api.ValueType{api.ValueTypeI32, api.ValueTypeI32, api.ValueTypeI32, api.ValueTypeI32},
			results:    []api.ValueType{api.ValueTypeI64},
		},
	}
	functions := compiled.ExportedFunctions()
	for name, signature := range expected {
		definition, ok := functions[name]
		if !ok || !slices.Equal(definition.ParamTypes(), signature.parameters) || !slices.Equal(definition.ResultTypes(), signature.results) {
			return fmt.Errorf("shared core export %s has an invalid signature", name)
		}
	}
	memory, ok := compiled.ExportedMemories()["memory"]
	if !ok {
		return errors.New("shared core memory export is missing")
	}
	maximum, bounded := memory.Max()
	if !bounded || maximum > maxMemoryPages {
		return errors.New("shared core memory export is not safely bounded")
	}
	return nil
}

func (c *Core) Close(ctx context.Context) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.runtime == nil {
		return nil
	}
	err := c.runtime.Close(ctx)
	c.runtime = nil
	c.compiled = nil
	return err
}

type Call struct {
	Operation string
	Input     []byte
}

type sessionContextKey struct{}

type session struct {
	mu           sync.Mutex
	core         *Core
	slotAcquired bool
	rlocked      bool
	module       api.Module
	abi          abiCalls
	stack        [4]uint64
}

func sessionFromContext(ctx context.Context, core *Core) *session {
	active, _ := ctx.Value(sessionContextKey{}).(*session)
	if active != nil && active.core == core {
		return active
	}
	return nil
}

// WithSession scopes one isolated WASM module instance to fn so multi-call
// operations for a single account do not re-instantiate the module per call.
// The instance is created lazily on the first Call/CallBatch and always closed
// before WithSession returns.
func (c *Core) WithSession(ctx context.Context, fn func(context.Context) error) (err error) {
	if sessionFromContext(ctx, c) != nil {
		return fn(ctx)
	}
	active := &session{core: c}
	defer func() {
		if closeErr := active.close(); closeErr != nil {
			err = errors.Join(err, closeErr)
		}
	}()
	return fn(context.WithValue(ctx, sessionContextKey{}, active))
}

func (s *session) acquire(ctx context.Context) error {
	if s.module != nil {
		return nil
	}
	if !s.slotAcquired {
		select {
		case s.core.slots <- struct{}{}:
			s.slotAcquired = true
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	if !s.rlocked {
		s.core.mu.RLock()
		s.rlocked = true
	}
	if s.core.runtime == nil || s.core.compiled == nil {
		return ErrClosed
	}
	module, err := s.core.runtime.InstantiateModule(ctx, s.core.compiled, wazero.NewModuleConfig().WithName(""))
	if err != nil {
		return fmt.Errorf("instantiate shared core: %w", err)
	}
	abi, err := sessionABICalls(module, &s.stack)
	if err != nil {
		_ = module.Close(context.Background())
		return err
	}
	s.module = module
	s.abi = abi
	return nil
}

func sessionABICalls(module api.Module, stack *[4]uint64) (abiCalls, error) {
	alloc := module.ExportedFunction("pomodorough_alloc")
	free := module.ExportedFunction("pomodorough_free_v2")
	dispatch := module.ExportedFunction("pomodorough_dispatch")
	memory := module.Memory()
	if alloc == nil || free == nil || dispatch == nil || memory == nil {
		return abiCalls{}, errors.New("shared core ABI exports are incomplete")
	}
	return abiCalls{
		allocate: func(ctx context.Context, length uint64) ([]uint64, error) {
			stack[0] = length
			if err := alloc.CallWithStack(ctx, stack[:1]); err != nil {
				return nil, err
			}
			return stack[:1], nil
		},
		free: func(ctx context.Context, pointer, length uint64) ([]uint64, error) {
			stack[0], stack[1] = pointer, length
			if err := free.CallWithStack(ctx, stack[:2]); err != nil {
				return nil, err
			}
			return stack[:1], nil
		},
		dispatch: func(ctx context.Context, operationPointer, operationLength, inputPointer, inputLength uint64) ([]uint64, error) {
			stack[0], stack[1], stack[2], stack[3] = operationPointer, operationLength, inputPointer, inputLength
			if err := dispatch.CallWithStack(ctx, stack[:4]); err != nil {
				return nil, err
			}
			return stack[:1], nil
		},
		read:  memory.Read,
		write: memory.Write,
	}, nil
}

func (s *session) callBatch(ctx context.Context, calls []Call) ([][]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.acquire(ctx); err != nil {
		return nil, err
	}
	results := make([][]byte, 0, len(calls))
	for _, call := range calls {
		result, err := callABI(ctx, s.abi, call.Operation, call.Input)
		if err != nil {
			if closeErr := s.resetModule(); closeErr != nil {
				err = errors.Join(err, closeErr)
			}
			return nil, err
		}
		results = append(results, result)
	}
	return results, nil
}

func (s *session) resetModule() error {
	if s.module == nil {
		return nil
	}
	module := s.module
	s.module = nil
	s.abi = abiCalls{}
	if closeErr := module.Close(context.Background()); closeErr != nil {
		return fmt.Errorf("close shared-core module: %w", closeErr)
	}
	return nil
}

func (s *session) close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	closeErr := s.resetModule()
	if s.rlocked {
		s.core.mu.RUnlock()
		s.rlocked = false
	}
	if s.slotAcquired {
		<-s.core.slots
		s.slotAcquired = false
	}
	return closeErr
}

func validateCalls(ctx context.Context, calls []Call) error {
	if len(calls) == 0 {
		return errors.New("shared core call batch must not be empty")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	for _, call := range calls {
		if len(call.Operation) == 0 || len(call.Input) == 0 {
			return errors.New("shared core operation and input must not be empty")
		}
		if len(call.Operation) > maxOperationBytes || len(call.Input) > maxInputBytes {
			return ErrInputTooLarge
		}
	}
	return nil
}

func (c *Core) Call(ctx context.Context, operation string, input []byte) ([]byte, error) {
	results, err := c.CallBatch(ctx, []Call{{Operation: operation, Input: input}})
	if err != nil {
		return nil, err
	}
	return results[0], nil
}

func (c *Core) CallBatch(ctx context.Context, calls []Call) (results [][]byte, err error) {
	if err := validateCalls(ctx, calls); err != nil {
		return nil, err
	}
	err = c.WithSession(ctx, func(sessionCtx context.Context) error {
		active := sessionFromContext(sessionCtx, c)
		var callErr error
		results, callErr = active.callBatch(sessionCtx, calls)
		return callErr
	})
	if err != nil {
		return nil, err
	}
	return results, nil
}

type abiCalls struct {
	allocate func(context.Context, uint64) ([]uint64, error)
	free     func(context.Context, uint64, uint64) ([]uint64, error)
	dispatch func(context.Context, uint64, uint64, uint64, uint64) ([]uint64, error)
	read     func(uint32, uint32) ([]byte, bool)
	write    func(uint32, []byte) bool
}

type ownedBuffer struct {
	pointer uint32
	length  uint32
}

// callABI dispatches one operation using the supplied ABI callbacks.

func callABI(ctx context.Context, abi abiCalls, operation string, input []byte) (result []byte, err error) {
	owned := make([]ownedBuffer, 0, 3)
	defer func() {
		if cleanupErr := freeOwnedBuffers(abi, owned); cleanupErr != nil {
			err = errors.Join(err, cleanupErr)
			result = nil
		}
	}()

	operationPointer, allocateErr := allocateAndWrite(ctx, abi, []byte(operation))
	if allocateErr != nil {
		return nil, allocateErr
	}
	owned = append(owned, ownedBuffer{operationPointer, uint32(len(operation))})
	inputPointer, allocateErr := allocateAndWrite(ctx, abi, input)
	if allocateErr != nil {
		return nil, allocateErr
	}
	owned = append(owned, ownedBuffer{inputPointer, uint32(len(input))})

	values, dispatchErr := abi.dispatch(
		ctx,
		uint64(operationPointer), uint64(len(operation)),
		uint64(inputPointer), uint64(len(input)),
	)
	if dispatchErr != nil {
		return nil, fmt.Errorf("dispatch shared core operation %q: %w", operation, dispatchErr)
	}
	if len(values) != 1 {
		return nil, fmt.Errorf("shared core returned %d values, want 1", len(values))
	}
	resultBuffer := ownedBuffer{pointer: uint32(values[0]), length: uint32(values[0] >> 32)}
	if resultBuffer.pointer != 0 && resultBuffer.length != 0 {
		owned = append(owned, resultBuffer)
	}
	return copyABIResult(abi, resultBuffer)
}

func freeOwnedBuffers(abi abiCalls, owned []ownedBuffer) error {
	var cleanupErr error
	for index := len(owned) - 1; index >= 0; index-- {
		buffer := owned[index]
		if buffer.pointer == 0 || buffer.length == 0 {
			continue
		}
		if err := freeBuffer(abi, buffer); err != nil {
			cleanupErr = errors.Join(cleanupErr, fmt.Errorf("free shared-core buffer %d/%d: %w", buffer.pointer, buffer.length, err))
		}
	}
	return cleanupErr
}

func freeBuffer(abi abiCalls, buffer ownedBuffer) error {
	values, err := abi.free(context.Background(), uint64(buffer.pointer), uint64(buffer.length))
	if err != nil {
		return err
	}
	if len(values) != 1 || values[0] != 1 {
		return fmt.Errorf("shared core rejected free with status %v", values)
	}
	return nil
}

func copyABIResult(abi abiCalls, buffer ownedBuffer) ([]byte, error) {
	if buffer.pointer == 0 || buffer.length == 0 {
		return nil, errors.New("shared core returned an empty result buffer")
	}
	if buffer.length > maxOutputBytes {
		return nil, errors.New("shared core output is too large")
	}
	view, ok := abi.read(buffer.pointer, buffer.length)
	if !ok {
		return nil, errors.New("shared core result is outside linear memory")
	}
	return append([]byte(nil), view...), nil
}

func allocateAndWrite(ctx context.Context, abi abiCalls, value []byte) (pointer uint32, err error) {
	values, err := abi.allocate(ctx, uint64(len(value)))
	if err != nil {
		return 0, fmt.Errorf("allocate shared core buffer: %w", err)
	}
	if len(values) != 1 {
		return 0, fmt.Errorf("shared core allocator returned %d values, want 1", len(values))
	}
	pointer = uint32(values[0])
	if len(value) > 0 && pointer == 0 {
		return 0, errors.New("shared core allocator returned a null pointer")
	}
	if len(value) > 0 && !abi.write(pointer, value) {
		cleanupErr := freeBuffer(abi, ownedBuffer{pointer: pointer, length: uint32(len(value))})
		writeErr := errors.New("shared core input is outside linear memory")
		if cleanupErr != nil {
			return 0, errors.Join(writeErr, fmt.Errorf("free failed allocation %d/%d: %w", pointer, len(value), cleanupErr))
		}
		return 0, writeErr
	}
	return pointer, nil
}

package server

import (
	"bytes"
	"encoding/json"
)

type wireTaskIDField struct {
	value        string
	present      bool
	explicitNull bool
}

func (field *wireTaskIDField) UnmarshalJSON(payload []byte) error {
	field.present = true
	if bytes.Equal(bytes.TrimSpace(payload), []byte("null")) {
		field.explicitNull = true
		field.value = ""
		return nil
	}
	field.explicitNull = false
	return json.Unmarshal(payload, &field.value)
}

// Preserve legacy string construction while distinguishing retarget null from
// omission in a single decode pass so strict unknown-field checks still run.
func (command *syncCommandJSON) UnmarshalJSON(payload []byte) error {
	var decoded struct {
		ID                string          `json:"id"`
		DeviceSequence    *int64          `json:"deviceSequence"`
		TimerID           string          `json:"timerId"`
		TaskID            wireTaskIDField `json:"taskId"`
		Type              string          `json:"type"`
		Phase             string          `json:"phase"`
		PlannedDurationMs *int64          `json:"plannedDurationMs"`
		OccurredAt        string          `json:"occurredAt"`
		HLCWallMs         *int64          `json:"hlcWallMs"`
		HLCCounter        *int64          `json:"hlcCounter"`
		ObservedElapsedMs *int64          `json:"observedElapsedMs"`
		OpenEnded         json.RawMessage `json:"openEnded"`
	}
	decoder := json.NewDecoder(bytes.NewReader(payload))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&decoded); err != nil {
		return err
	}
	*command = syncCommandJSON{
		ID:                 decoded.ID,
		DeviceSequence:     decoded.DeviceSequence,
		TimerID:            decoded.TimerID,
		TaskID:             decoded.TaskID.value,
		TaskIDExplicitNull: decoded.TaskID.explicitNull,
		TaskIDPresent:      decoded.TaskID.present,
		Type:               decoded.Type,
		Phase:              decoded.Phase,
		PlannedDurationMs:  decoded.PlannedDurationMs,
		OccurredAt:         decoded.OccurredAt,
		HLCWallMs:          decoded.HLCWallMs,
		HLCCounter:         decoded.HLCCounter,
		ObservedElapsedMs:  decoded.ObservedElapsedMs,
		OpenEnded:          decoded.OpenEnded,
	}
	return nil
}

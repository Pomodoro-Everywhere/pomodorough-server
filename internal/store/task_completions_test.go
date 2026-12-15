package store

import "testing"

func TestValidateCompletionProjection(t *testing.T) {
	done, reopened := true, false
	zero, unsafe := int64(0), MaxSafeRevision+1
	first := coreTaskCompletion{"first", &done, "10000000-0000-4000-8000-000000000001", &zero}
	second := first
	second.TaskID = "second"
	ids := []string{"second", "first"}
	if got, err := validateCompletionProjection(ids, []coreTaskCompletion{first, second}); err != nil || len(got) != 2 {
		t.Fatalf("projection %v, %v", got, err)
	}
	for _, bad := range [][]coreTaskCompletion{
		nil, {second, first}, {first, first},
		{{"other", &done, first.EditID, &zero}},
		{{"first", &done, "bad", &zero}},
		{{"first", nil, first.EditID, &zero}},
		{{"first", &done, first.EditID, nil}},
		{{"first", &done, first.EditID, &unsafe}},
		{{"first", &reopened, first.EditID, &zero}},
	} {
		if _, err := validateCompletionProjection(ids, bad); err == nil {
			t.Fatalf("accepted invalid projection %v", bad)
		}
	}
}

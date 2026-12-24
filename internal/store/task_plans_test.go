package store

import "testing"

func TestValidatePlanProjection(t *testing.T) {
	day, noDay, badDay := "2026-12-24", (*string)(nil), "2026-13-01"
	three, thirteen := int64(3), int64(13)
	rank, noRank, unsafe, now := int64(-1024), int64(0), MaxSafeRevision+1, int64(42)
	const edit = "10000000-0000-4000-8000-000000000001"
	planned := coreTaskPlan{"first", &day, &rank, &three, edit, &now}
	adopted := coreTaskPlan{"second", noDay, &noRank, &three, edit, &noRank}
	cleared := coreTaskPlan{"third", noDay, &noRank, nil, edit, &now}
	ids := []string{"third", "second", "first"}
	if got, err := validatePlanProjection(ids, []coreTaskPlan{planned, adopted, cleared}); err != nil || len(got) != 3 {
		t.Fatalf("projection %v, %v", got, err)
	}
	for name, bad := range map[string][]coreTaskPlan{
		"missing list":           nil,
		"unordered":              {adopted, planned},
		"repeated task":          {planned, planned},
		"unknown task":           {{"other", &day, &rank, nil, edit, &now}},
		"day outside a calendar": {{"first", &badDay, &rank, nil, edit, &now}},
		"missing rank":           {{"first", &day, nil, nil, edit, &now}},
		"unsafe rank":            {{"first", &day, &unsafe, nil, edit, &now}},
		"rank without a day":     {{"first", noDay, &rank, nil, edit, &now}},
		"estimate too large":     {{"first", &day, &rank, &thirteen, edit, &now}},
		"bad edit ID":            {{"first", &day, &rank, nil, "bad", &now}},
		"missing time":           {{"first", &day, &rank, nil, edit, nil}},
		"unsafe time":            {{"first", &day, &rank, nil, edit, &unsafe}},
		"empty adopted plan":     {{"first", noDay, &noRank, nil, edit, &noRank}},
	} {
		if _, err := validatePlanProjection(ids, bad); err == nil {
			t.Errorf("accepted projection with %s", name)
		}
	}
}

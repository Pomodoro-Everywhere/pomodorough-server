package config

import "testing"

func TestLoadReadsHistorySealDays(t *testing.T) {
	for value, want := range map[string]int{"": 0, "0": 0, "30": 30, " 90 ": 90, "3650": 3650} {
		t.Run("value="+value, func(t *testing.T) {
			setConfigEnvironment(t)
			t.Setenv("HISTORY_SEAL_DAYS", value)
			cfg, err := Load()
			if err != nil || cfg.HistorySealDays != want {
				t.Fatalf("HistorySealDays = %d, %v; want %d", cfg.HistorySealDays, err, want)
			}
		})
	}
}

func TestLoadRejectsInvalidHistorySealDays(t *testing.T) {
	for _, value := range []string{"-1", "1", "29", "3651", "30.5", "30d", "soon"} {
		t.Run(value, func(t *testing.T) {
			setConfigEnvironment(t)
			t.Setenv("HISTORY_SEAL_DAYS", value)
			if _, err := Load(); err == nil {
				t.Fatalf("Load accepted HISTORY_SEAL_DAYS %q", value)
			}
		})
	}
}

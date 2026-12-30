package store

import (
	"context"
	"slices"
	"testing"
	"time"
)

func TestPushWakeSkipsDevicesWithoutALiveSession(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	userStore, db, userID, now := openTestUser(t, "push-signed-out-device")
	defer db.Close()
	session := func(id, device string, lifetime time.Duration) {
		t.Helper()
		if err := CreateSession(ctx, db, Session{
			ID: id, Kind: "native", DeviceID: device, Platform: "ios", CreatedAt: now, ExpiresAt: now.Add(lifetime),
		}, []TokenRecord{{Hash: testTokenHash(t, userID), Kind: "access", CreatedAt: now, ExpiresAt: now.Add(lifetime)}}); err != nil {
			t.Fatal(err)
		}
	}
	session("signed-in", "device-signed-in", 24*time.Hour)
	session("signed-out", "device-signed-out", 24*time.Hour)
	session("expired", "device-expired", time.Minute)
	for _, device := range []string{"device-signed-in", "device-signed-out", "device-expired", "browser-no-session"} {
		if err := userStore.UpsertPushRegistrationForGeneration(ctx, userID, 1, PushRegistration{
			DeviceID: device, Platform: "fcm", Token: "wake-registration-" + device,
		}, now); err != nil {
			t.Fatal(err)
		}
	}
	if err := userStore.RevokeSessionForGeneration(ctx, userID, 1, "signed-out", now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	assertWakes := func(want ...string) {
		t.Helper()
		regs, err := userStore.ListPushRegistrationsForGeneration(ctx, userID, 1, "", now.Add(time.Hour))
		if err != nil {
			t.Fatal(err)
		}
		var got []string
		for _, reg := range regs {
			got = append(got, reg.DeviceID)
		}
		slices.Sort(got)
		if !slices.Equal(got, want) {
			t.Fatalf("woken devices = %v, want %v", got, want)
		}
	}
	assertWakes("browser-no-session", "device-signed-in")

	// A device that signs in again is woken again. A late revocation of its old
	// session must not silence the new one.
	session("signed-in-again", "device-signed-out", 24*time.Hour)
	if err := userStore.RevokeSessionForGeneration(ctx, userID, 1, "signed-out", now.Add(2*time.Minute)); err != nil {
		t.Fatal(err)
	}
	assertWakes("browser-no-session", "device-signed-in", "device-signed-out")
}

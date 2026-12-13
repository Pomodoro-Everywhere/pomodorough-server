package server

import (
	"net/http"
	"testing"
)

const fixturePublicURLR55S07 = "https://pomodorough.egigoka.me"

// originCaseR55S07 pairs a PUBLIC_URL spelling with an Origin header value
// and whether they name the same web origin.
type originCaseR55S07 struct {
	name      string
	publicURL string
	origin    string
	same      bool
}

// Scheme and host compare without case and a scheme's default port equals no
// port, in either value. Every other difference still fails.
var originCasesR55S07 = []originCaseR55S07{
	{"exact", fixturePublicURLR55S07, fixturePublicURLR55S07, true},
	{"upper-case host", fixturePublicURLR55S07, "https://POMODOROUGH.Egigoka.ME", true},
	{"upper-case scheme", fixturePublicURLR55S07, "HTTPS://pomodorough.egigoka.me", true},
	{"explicit default https port", fixturePublicURLR55S07, "https://pomodorough.egigoka.me:443", true},
	{"public URL with capitals and port", "https://Pomodorough.Egigoka.me:443", fixturePublicURLR55S07, true},
	{"both spelled differently", "HTTPS://POMODOROUGH.EGIGOKA.ME", "https://pomodorough.egigoka.me:443", true},
	{"explicit default http port", "http://127.0.0.1:80", "http://127.0.0.1", true},
	{"same non-default port", "http://127.0.0.1:8080", "http://127.0.0.1:8080", true},
	{"ipv6 default port", "https://[::1]", "https://[::1]:443", true},

	{"other host", fixturePublicURLR55S07, "https://attacker.invalid", false},
	{"sibling host", fixturePublicURLR55S07, "https://sibling.egigoka.me", false},
	{"host with public host as prefix", fixturePublicURLR55S07, "https://pomodorough.egigoka.me.attacker.invalid", false},
	{"other scheme", fixturePublicURLR55S07, "http://pomodorough.egigoka.me", false},
	{"https default port on http", fixturePublicURLR55S07, "http://pomodorough.egigoka.me:443", false},
	{"http default port on https", fixturePublicURLR55S07, "https://pomodorough.egigoka.me:80", false},
	{"non-default port", fixturePublicURLR55S07, "https://pomodorough.egigoka.me:8443", false},
	{"default port spelled with zero", fixturePublicURLR55S07, "https://pomodorough.egigoka.me:0443", false},
	{"empty port", fixturePublicURLR55S07, "https://pomodorough.egigoka.me:", false},
	{"different non-default ports", "http://127.0.0.1:8080", "http://127.0.0.1:8081", false},
	{"null origin", fixturePublicURLR55S07, "null", false},
	{"empty origin", fixturePublicURLR55S07, "", false},
	{"trailing slash", fixturePublicURLR55S07, "https://pomodorough.egigoka.me/", false},
	{"path", fixturePublicURLR55S07, "https://pomodorough.egigoka.me/app", false},
	{"query", fixturePublicURLR55S07, "https://pomodorough.egigoka.me?x=1", false},
	{"fragment", fixturePublicURLR55S07, "https://pomodorough.egigoka.me#x", false},
	{"user info", fixturePublicURLR55S07, "https://user@pomodorough.egigoka.me", false},
	{"percent-encoded host", fixturePublicURLR55S07, "https://pomodorough%2Eegigoka.me", false},
	{"no scheme", fixturePublicURLR55S07, "pomodorough.egigoka.me", false},
	{"scheme-relative", fixturePublicURLR55S07, "//pomodorough.egigoka.me", false},
	{"surrounding space", fixturePublicURLR55S07, " https://pomodorough.egigoka.me", false},
	{"trailing tab", fixturePublicURLR55S07, "https://pomodorough.egigoka.me\t", false},
	{"Kelvin sign folds to k under Unicode rules", "https://k.example", "https://K.example", false},
	{"non-ASCII host", fixturePublicURLR55S07, "https://pomodorough.egigoka.mé", false},
	{"invalid public URL fails closed", "https://pomodorough.egigoka.me/", fixturePublicURLR55S07, false},
	{"empty public URL fails closed", "", "", false},
}

func TestR55S07OriginMatchesPublicURLWithoutLooseningOtherDifferences(t *testing.T) {
	t.Parallel()
	for _, test := range originCasesR55S07 {
		t.Run(test.name, func(t *testing.T) {
			application := &Server{}
			application.cfg.PublicURL = test.publicURL
			if got := application.isPublicOrigin(test.origin); got != test.same {
				t.Fatalf("isPublicOrigin(%q) with PUBLIC_URL %q = %v, want %v", test.origin, test.publicURL, got, test.same)
			}
		})
	}
}

// Both comparison sites use the rule: the CSRF check on a mutation, and the
// R55-S05 Origin fallback for a request without Fetch Metadata. A browser
// sends the serialized origin, so the request below differs from a PUBLIC_URL
// written with capitals and :443 only in spelling and must be served.
func TestR55S07CSRFAndOriginFallbackAcceptEquivalentPublicURLSpelling(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	fixture.application.cfg.PublicURL = "HTTPS://Pomodorough.Egigoka.ME:443"
	for _, route := range []accountRouteR55S05{postSyncR55S05, getMeR55S05} {
		response := sendR55S05(t, fixture, route, cookieWithCSRFR55S05, noFetchMetadataR55S05)
		if response.Code != http.StatusOK {
			t.Fatalf("%s with PUBLIC_URL spelled differently: status = %d body=%s", route.method, response.Code, response.Body.String())
		}
	}
	if charges := accountChargesR55S05(fixture); charges != 2 {
		t.Fatalf("account charges = %d, want 2", charges)
	}
}

// An Origin that differs from PUBLIC_URL in more than spelling is refused by
// both sites, before the charge, with or without Fetch Metadata.
func TestR55S07DifferentOriginStillFailsBothChecks(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	for _, origin := range []string{
		"https://pomodorough.egigoka.me:8443",
		"http://pomodorough.egigoka.me",
		"https://pomodorough.egigoka.me.attacker.invalid",
	} {
		for _, site := range []string{"", "same-origin"} {
			context := fetchContextR55S05{site: site, origin: origin}
			response := sendR55S05(t, fixture, postSyncR55S05, cookieWithCSRFR55S05, context)
			assertForbiddenR55S05(t, response)
			if site == "" {
				assertForbiddenR55S05(t, sendR55S05(t, fixture, getMeR55S05, cookieWithoutCSRFR55S05, context))
			}
		}
	}
	if charges := accountChargesR55S05(fixture); charges != 0 {
		t.Fatalf("account charged %d times, want 0", charges)
	}
}

// Equivalent spellings of the public origin in the Origin header pass the
// CSRF check under Fetch Metadata too.
func TestR55S07EquivalentOriginSpellingPassesCSRF(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	for _, origin := range []string{"https://POMODOROUGH.egigoka.me", "https://pomodorough.egigoka.me:443"} {
		context := fetchContextR55S05{site: "same-origin", origin: origin}
		if response := sendR55S05(t, fixture, postSyncR55S05, cookieWithCSRFR55S05, context); response.Code != http.StatusOK {
			t.Fatalf("sync with Origin %q: status = %d body=%s", origin, response.Code, response.Body.String())
		}
	}
}

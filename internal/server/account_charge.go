package server

import (
	"net/http"
	"time"
)

// csrfRequirement says whether a route needs a cookie request's CSRF proof.
// Reads leave it out; mutations, including deletion receipts, require it.
type csrfRequirement bool

const (
	csrfNotRequired csrfRequirement = false
	csrfRequired    csrfRequirement = true
)

// chargeVerifiedAccount admits a request whose credential is already verified
// into its account allowance. It writes the refusal and returns false for a
// cookie request from another origin or, where the route requires it, without
// a valid CSRF proof (403, uncharged), or for a spent allowance (429). The
// session cookie is SameSite=Lax, so a page on a sibling subdomain of the same
// registrable domain still sends it; refusing such requests before the charge
// keeps that page from holding the account at 429 with plain GETs or forged
// mutations. Bearer requests carry no ambient credential and are charged
// unchecked.
func (s *Server) chargeVerifiedAccount(w http.ResponseWriter, r *http.Request, identity principal, csrf csrfRequirement) bool {
	if identity.Method == "cookie" && !s.cookieRequestProven(r, identity, csrf) {
		writeAPIError(w, r, http.StatusForbidden, "forbidden")
		return false
	}
	if allowed, retryAfter := s.accountLimiter.allow(identity.UserID, time.Now()); !allowed {
		s.writeRateLimit(w, r, "account", retryAfter)
		return false
	}
	return true
}

func (s *Server) cookieRequestProven(r *http.Request, identity principal, csrf csrfRequirement) bool {
	if !s.cookieRequestFromThisOrigin(r) {
		return false
	}
	return csrf == csrfNotRequired || s.validCSRF(r, identity)
}

// cookieRequestFromThisOrigin reads Fetch Metadata: only "same-origin" and
// "none" (a URL the user typed or bookmarked) come from this site, and any
// other or unknown value is refused. Browsers that predate Fetch Metadata send
// no Sec-Fetch-Site; for them an Origin header, when present, must be this
// origin, and a request with neither header is served as before, which keeps
// such browsers, tools and tests working.
func (s *Server) cookieRequestFromThisOrigin(r *http.Request) bool {
	switch r.Header.Get("Sec-Fetch-Site") {
	case "same-origin", "none":
		return true
	case "":
		origin := r.Header.Get("Origin")
		return origin == "" || s.isPublicOrigin(origin)
	default:
		return false
	}
}

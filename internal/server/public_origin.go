package server

import (
	"net/url"
	"strings"
)

// webOrigin is a serialized origin in comparable form: lowercase scheme and
// host, and an empty port when the port is the scheme's default.
type webOrigin struct {
	scheme string
	host   string
	port   string
}

var defaultOriginPorts = map[string]string{"https": "443", "http": "80"}

// isPublicOrigin reports whether an Origin header names the PUBLIC_URL origin.
// Scheme and host compare case-insensitively and a scheme's default port
// equals no port, so PUBLIC_URL may be written with capitals or ":443" while
// browsers send the serialized form. Every other difference fails: another
// host, scheme or port, and any value that is not a bare scheme://host[:port],
// such as "null", a path, user info or a percent-encoded host.
func (s *Server) isPublicOrigin(origin string) bool {
	request, ok := parseWebOrigin(origin)
	if !ok {
		return false
	}
	public, ok := parseWebOrigin(s.cfg.PublicURL)
	return ok && request == public
}

// parseWebOrigin accepts printable ASCII only, so case folding cannot map a
// Unicode lookalike onto an ASCII host, and requires the value to be exactly
// the parsed scheme and host, so url.Parse leniency cannot widen a match.
func parseWebOrigin(raw string) (webOrigin, bool) {
	if !printableASCII(raw) {
		return webOrigin{}, false
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Host == "" || strings.HasSuffix(parsed.Host, ":") ||
		!strings.EqualFold(raw, parsed.Scheme+"://"+parsed.Host) {
		return webOrigin{}, false
	}
	port := parsed.Port()
	if port == defaultOriginPorts[parsed.Scheme] {
		port = ""
	}
	return webOrigin{scheme: parsed.Scheme, host: strings.ToLower(parsed.Hostname()), port: port}, true
}

func printableASCII(value string) bool {
	for index := 0; index < len(value); index++ {
		if value[index] <= ' ' || value[index] > '~' {
			return false
		}
	}
	return true
}

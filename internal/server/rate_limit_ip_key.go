package server

import "net/netip"

// ipv6RateLimitPrefixBits is the smallest IPv6 allocation a single subscriber
// receives. One host can use every address inside it, so the whole prefix is
// one rate-limit identity.
const ipv6RateLimitPrefixBits = 64

// ipRateLimitKey maps a client address to the identity that shares one
// per-IP rate-limit bucket (the sign-in, refresh and deletion-receipt routes
// draw from the same bucket): an IPv4 address (also when it arrives as
// an IPv4-mapped IPv6 address) is its own identity, an IPv6 address shares
// the identity of its /64 prefix. A value that is not an IP address is its
// own identity.
func ipRateLimitKey(clientAddress string) string {
	address, err := netip.ParseAddr(clientAddress)
	if err != nil {
		return clientAddress
	}
	address = normalizedAddress(address)
	if address.Is4() {
		return address.String()
	}
	prefix, err := address.Prefix(ipv6RateLimitPrefixBits)
	if err != nil {
		// Unreachable for a zoneless IPv6 address; the address stays limited on its own.
		return address.String()
	}
	return prefix.String()
}

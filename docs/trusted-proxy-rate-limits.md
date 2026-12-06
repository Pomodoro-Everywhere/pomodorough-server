# Trusted proxy client addresses

Per-IP rate limiting uses the TCP peer address unless both
`TRUSTED_PROXY_CIDRS` and `TRUSTED_PROXY_HOPS` are configured. Loopback is not
implicitly trusted.

`TRUSTED_PROXY_CIDRS` is a comma-separated list of IPv4 or IPv6 CIDRs.
`TRUSTED_PROXY_HOPS` is the exact number of proxies between the client and this
server, including the direct peer. Values from 1 through 16 are accepted.

For one local reverse proxy:

```env
TRUSTED_PROXY_CIDRS=127.0.0.0/8,::1/128
TRUSTED_PROXY_HOPS=1
```

For an edge proxy followed by an internal proxy, list both proxy networks and
set the hop count to two. Do not include ordinary client networks in the trusted
CIDRs.

## Header contract

Configure the public edge to remove any incoming `X-Forwarded-For` value or
append the directly observed source address. Every intermediate proxy must
append its directly observed source address without reordering the chain. The
server reads from the right edge, validates the configured trusted hops, and
uses the address immediately left of that boundary. Extra valid addresses to
the left cannot select the limiter identity.

Each chain element must be an IPv4 address, IPv6 address, IPv4 address with a
port, or bracketed IPv6 address with a port. Multiple header fields, empty or
invalid elements, overlong chains, untrusted required hops, and a boundary that
still belongs to a trusted proxy network invalidate the entire header. The
request remains serviceable, but rate limiting falls back to the direct peer.

## Limiter identity

The shared per-IP limit covers the sign-in and token-refresh routes and the
unauthenticated deletion-receipt lookup. It allows 30 requests per minute for
one limiter identity on
`GET /auth/google/start`, `GET /auth/google/callback`,
`POST /api/v1/auth/google/challenge`, `POST /api/v1/auth/google/exchange`,
`POST /api/v1/auth/refresh`, and `POST /api/v1/account/deletion-receipt`
together. The identity is derived from the client address that the rules above
select:

- An IPv4 address is its own identity. An IPv4-mapped IPv6 address
  (`::ffff:198.51.100.7`) is the same identity as its IPv4 address.
- An IPv6 address shares the identity of its /64 prefix. A /64 is the smallest
  allocation a single subscriber receives and one host can use every address
  inside it, so all addresses of `2001:db8:1:2::/64` share one limit and
  `2001:db8:1:3::/64` has its own.
- A peer value that is not an IP address is its own identity.

## Limiter table

Each limiter keeps at most 4096 identities in process memory. The table never
grows beyond that bound, and a request is never refused only because the table
is full. When a request arrives from an identity that a full table does not
hold, the limiter makes room in this order:

1. It drops every identity whose one-minute window has expired.
2. If none has expired, it evicts one identity that is below its limit, the
   one with the oldest window first.
3. Only if every identity in the table is at its limit, it evicts the one with
   the oldest window.

An identity that reached its limit therefore stays limited while any identity
below the limit can make room. Eviction only resets the count of the evicted
identity. A sender that controls more than 4096 identities (for example an IPv6
allocation larger than a /52) can make the limiter forget older identities, so
the limiter does not bound such a sender; it can no longer lock out other
clients. Bound such senders at the network edge or the reverse proxy.

The per-account limiter (240 authenticated requests per minute) uses the same
table rule with the user identifier as the identity, so it evicts nothing while
fewer than 4096 accounts reach it inside one minute. Every route charges it
only after the request's credential is verified, so a forged token that names
a user identifier never counts against that account. A cookie request is also
refused before the charge when it comes from another origin or, on a route
that requires one, lacks a valid CSRF proof.

## Deployment checks

Restrict `LISTEN_ADDR` with host or network policy so clients cannot bypass the
configured proxies. Treat proxy topology changes as configuration changes:
update CIDRs and hop count together, restart the service, then verify different
clients receive independent per-IP rate-limit buckets. If topology is
uncertain, remove both variables and use direct-peer limiting.

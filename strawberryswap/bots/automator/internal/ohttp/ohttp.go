// Package ohttp is the relay's end of Oblivious HTTP (RFC 9458). A wallet encrypts each request to the relay's public
// key (HPKE, RFC 9180) and gets its answer encrypted back, so whatever terminates TLS in front of the relay (a CDN, a
// reverse proxy) carries both without reading them, and sees one size of message in each direction. It still sees who
// connects and when; the relay, behind it, sees what is asked but not by whom (package privacy).
package ohttp

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/hpke"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"strings"
)

const (
	RequestType  = "message/ohttp-req"
	ResponseType = "message/ohttp-res"

	maxRequest = 40 << 10 // the largest API request (32 KiB), its padding and its encapsulation
	headerSize = 1 + 3*2  // key id, KEM id, KDF id, AEAD id
	keySize    = 16       // AES-128-GCM's key: also the length of the response secret and nonce, max(Nn, Nk)
	nonceSize  = 12
)

var (
	errNotSealed = errors.New("ohttp: not sealed to this key")
	errMalformed = errors.New("ohttp: malformed binary HTTP message")
)

// Gateway opens requests sealed to its key. The key is the relay's identity for wallets: they carry its public half in
// their build and never take one from the network, where the proxy in front could swap it.
type Gateway struct {
	key    hpke.PrivateKey
	header []byte // the first bytes of every request sealed to this key
}

// ParseKey derives the gateway's key pair from 32 random bytes in hex (openssl rand -hex 32). DHKEM(P-256), because
// every browser has P-256 in Web Crypto.
func ParseKey(seedHex string) (*Gateway, error) {
	seed, err := hex.DecodeString(seedHex)
	if err != nil || len(seed) != 32 {
		return nil, errors.New("must be 64 hex characters (openssl rand -hex 32)")
	}
	key, err := hpke.DHKEM(ecdh.P256()).DeriveKeyPair(seed)
	if err != nil {
		return nil, err
	}
	// The id tells a request sealed to a replaced key from a damaged one.
	id := sha256.Sum256(key.PublicKey().Bytes())
	return newGateway(key, id[0]), nil
}

func newGateway(key hpke.PrivateKey, id byte) *Gateway {
	h := binary.BigEndian.AppendUint16([]byte{id}, key.KEM().ID())
	h = binary.BigEndian.AppendUint16(h, hpke.HKDFSHA256().ID())
	return &Gateway{key: key, header: binary.BigEndian.AppendUint16(h, hpke.AES128GCM().ID())}
}

// KeyConfig is the public key configuration (RFC 9458 section 3.1) that a wallet's build carries.
func (g *Gateway) KeyConfig() []byte {
	c := append(bytes.Clone(g.header[:3]), g.key.PublicKey().Bytes()...)
	c = binary.BigEndian.AppendUint16(c, 4) // one symmetric suite: KDF id, AEAD id
	return append(c, g.header[3:]...)
}

// Handler serves `api` to sealed requests only. An answer to a request it could open is always sealed, errors
// included; the clear ones say that the envelope itself was wrong.
func (g *Gateway) Handler(api http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Content-Type") != RequestType {
			http.Error(w, "content-type must be "+RequestType, http.StatusUnsupportedMediaType)
			return
		}
		sealed, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRequest))
		if err != nil {
			http.Error(w, "request too large", http.StatusRequestEntityTooLarge)
			return
		}
		rc, enc, plain, err := g.open(sealed)
		if err != nil {
			w.Header().Set("Content-Type", "application/problem+json") // RFC 9458 section 5.3
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"type":"https://iana.org/assignments/http-problem-types#ohttp-key","title":"not sealed to this relay's key"}`)
			return
		}
		rec := &recorder{header: http.Header{}}
		if req, err := decodeRequest(plain); err != nil {
			rec.WriteHeader(http.StatusBadRequest)
		} else {
			api.ServeHTTP(rec, req.WithContext(r.Context()))
		}
		nonce := make([]byte, keySize)
		_, _ = rand.Read(nonce) // never fails (crypto/rand)
		answer, err := sealResponse(rc, enc, nonce, rec.encode())
		if err != nil {
			http.Error(w, "internal error", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", ResponseType)
		_, _ = w.Write(answer)
	})
}

// open removes the encapsulation (RFC 9458 section 4.3). The HPKE context and the encapsulated key are what the answer
// is sealed with.
func (g *Gateway) open(sealed []byte) (rc *hpke.Recipient, enc, plain []byte, err error) {
	encSize := len(g.key.PublicKey().Bytes()) // for DHKEM an encapsulated key is a public key
	if len(sealed) < headerSize+encSize || !bytes.Equal(sealed[:headerSize], g.header) {
		return nil, nil, nil, errNotSealed
	}
	enc = sealed[headerSize : headerSize+encSize]
	info := append([]byte("message/bhttp request\x00"), g.header...)
	rc, err = hpke.NewRecipient(enc, g.key, hpke.HKDFSHA256(), hpke.AES128GCM(), info)
	if err != nil {
		return nil, nil, nil, errNotSealed
	}
	plain, err = rc.Open(nil, sealed[headerSize+encSize:])
	if err != nil {
		return nil, nil, nil, errNotSealed
	}
	return rc, enc, plain, nil
}

// sealResponse encapsulates an answer (RFC 9458 section 4.4). A fresh nonce gives every answer its own key, also when
// the proxy in front replays a request.
func sealResponse(rc *hpke.Recipient, enc, nonce, plain []byte) ([]byte, error) {
	secret, err := rc.Export("message/bhttp response", keySize)
	if err != nil {
		return nil, err
	}
	prk, err := hkdf.Extract(sha256.New, secret, append(bytes.Clone(enc), nonce...))
	if err != nil {
		return nil, err
	}
	key, err := hkdf.Expand(sha256.New, prk, "key", keySize)
	if err != nil {
		return nil, err
	}
	iv, err := hkdf.Expand(sha256.New, prk, "nonce", nonceSize)
	if err != nil {
		return nil, err
	}
	blk, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(blk)
	if err != nil {
		return nil, err
	}
	return aead.Seal(bytes.Clone(nonce), iv, plain, nil), nil
}

// ---------------------------------------------------------------------------------- binary HTTP messages (RFC 9292)

// block is what answers are padded to (and requests, by the wallet): every message of the intent API fits in one, so
// on the wire a parameter check, an order and a status poll look the same.
const block = 1 << 10

// reader walks a binary message; after the first malformed field every read is empty and `bad` stays set.
type reader struct {
	b   []byte
	bad bool
}

// varint reads a QUIC variable-length integer (RFC 9000 section 16).
func (r *reader) varint() uint64 {
	if len(r.b) == 0 || len(r.b) < 1<<(r.b[0]>>6) {
		r.b, r.bad = nil, true
		return 0
	}
	n := 1 << (r.b[0] >> 6)
	v := uint64(r.b[0] & 0x3f)
	for _, c := range r.b[1:n] {
		v = v<<8 | uint64(c)
	}
	r.b = r.b[n:]
	return v
}

// bytes reads a length-prefixed byte string.
func (r *reader) bytes() []byte {
	n := r.varint()
	if n > uint64(len(r.b)) {
		r.b, r.bad = nil, true
		return nil
	}
	v := r.b[:n]
	r.b = r.b[n:]
	return v
}

// section is bytes() for the parts at the end of a message, which its encoder may leave out when they are empty.
func (r *reader) section() []byte {
	if len(r.b) == 0 {
		return nil
	}
	return r.bytes()
}

// decodeRequest reads a request of known length. The scheme and the authority are not used (this gateway serves one
// API and forwards nothing), and of the header fields only the content type is.
func decodeRequest(b []byte) (*http.Request, error) {
	r := reader{b: b}
	framing := r.varint()
	method := string(r.bytes())
	_, _ = r.bytes(), r.bytes()
	path := string(r.bytes())
	fields := reader{b: r.section()}
	body := r.section()
	r.section() // trailers
	if framing != 0 || r.bad || !strings.HasPrefix(path, "/") || len(bytes.Trim(r.b, "\x00")) != 0 {
		return nil, errMalformed
	}
	req, err := http.NewRequest(method, path, bytes.NewReader(body))
	if err != nil {
		return nil, errMalformed
	}
	for len(fields.b) > 0 {
		name, value := string(fields.bytes()), string(fields.bytes())
		switch strings.ToLower(name) {
		case "content-type":
			req.Header.Set("Content-Type", value)
		case "", "expect": // a nameless field; and there is no 100 (Continue) to give (RFC 9458 section 5.1)
			return nil, errMalformed
		}
	}
	if fields.bad {
		return nil, errMalformed
	}
	return req, nil
}

// recorder keeps the API's answer in memory, to be sealed.
type recorder struct {
	header http.Header
	status int
	body   bytes.Buffer
}

func (r *recorder) Header() http.Header { return r.header }

func (r *recorder) WriteHeader(status int) {
	if r.status == 0 {
		r.status = status
	}
}

func (r *recorder) Write(p []byte) (int, error) {
	r.WriteHeader(http.StatusOK)
	return r.body.Write(p)
}

// encode writes the answer as a response of known length, padded to a whole number of blocks.
func (r *recorder) encode() []byte {
	r.WriteHeader(http.StatusOK)
	var fields []byte
	if ct := r.header.Get("Content-Type"); ct != "" {
		fields = appendBytes(appendBytes(nil, []byte("content-type")), []byte(ct))
	}
	m := appendVarint(appendVarint(nil, 1), uint64(r.status))
	m = appendBytes(appendBytes(m, fields), r.body.Bytes())
	m = appendVarint(m, 0) // no trailers
	return append(m, make([]byte, (block-len(m)%block)%block)...)
}

func appendBytes(b, v []byte) []byte { return append(appendVarint(b, uint64(len(v))), v...) }

func appendVarint(b []byte, v uint64) []byte {
	switch {
	case v < 1<<6:
		return append(b, byte(v))
	case v < 1<<14:
		return binary.BigEndian.AppendUint16(b, uint16(v)|1<<14)
	default: // 4 bytes hold up to 2^30 - 1, far above any answer here
		return binary.BigEndian.AppendUint32(b, uint32(v)|1<<31)
	}
}

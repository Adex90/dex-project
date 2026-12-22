package ohttp

import (
	"bytes"
	"crypto/ecdh"
	"crypto/hpke"
	"encoding/hex"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func unhex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(strings.Join(strings.Fields(s), ""))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// The complete example of RFC 9458, appendix A: an X25519 key with id 1.
func TestRFC9458Example(t *testing.T) {
	key, err := hpke.DHKEM(ecdh.X25519()).NewPrivateKey(unhex(t, "3c168975674b2fa8e465970b79c8dcf09f1c741626480bd4c6162fc5b6a98e1a"))
	if err != nil {
		t.Fatal(err)
	}
	g := newGateway(key, 1)
	// The example's configuration also offers ChaCha20-Poly1305; ours offers the suite it uses.
	if got := g.KeyConfig(); !bytes.Equal(got, unhex(t, "01002031e1f05a740102115220e9af918f738674aec95f54db6e04eb705aae8e798155 0004 00010001")) {
		t.Fatalf("key configuration %x", got)
	}
	rc, enc, plain, err := g.open(unhex(t, `
		010020000100014b28f881333e7c164ffc499ad9796f877f4e1051ee6d31bad1
		9dec96c208b4726374e469135906992e1268c594d2a10c695d858c40a026e796
		5e7d86b83dd440b2c0185204b4d63525`))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(plain, unhex(t, "00034745540568747470730b6578616d706c652e636f6d012f")) {
		t.Fatalf("request %x", plain)
	}
	req, err := decodeRequest(plain)
	if err != nil || req.Method != "GET" || req.URL.Path != "/" {
		t.Fatalf("decoded request: %v %v", req, err)
	}
	answer, err := sealResponse(rc, enc, unhex(t, "c789e7151fcba46158ca84b04464910d"), unhex(t, "0140c8"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(answer, unhex(t, "c789e7151fcba46158ca84b04464910d86f9013e404feea014e7be4a441f234f857fbd")) {
		t.Fatalf("sealed answer %x", answer)
	}
}

func TestDecodeRequest(t *testing.T) {
	// RFC 9292, section 5.1: GET https://www.example.com/hello.txt with three header fields.
	example := unhex(t, `
		00034745 54056874 74707300 0a2f6865 6c6c6f2e 74787440 6c0a7573 65722d61
		67656e74 34637572 6c2f372e 31362e33 206c6962 6375726c 2f372e31 362e3320
		4f70656e 53534c2f 302e392e 376c207a 6c69622f 312e322e 3304686f 73740f77
		77772e65 78616d70 6c652e63 6f6d0f61 63636570 742d6c61 6e677561 67650665
		6e2c206d 690000`)
	for name, b := range map[string][]byte{
		"whole":     example,
		"truncated": example[:len(example)-2], // an empty body and no trailers may be left out
		"padded":    append(bytes.Clone(example), make([]byte, 100)...),
	} {
		req, err := decodeRequest(b)
		if err != nil || req.Method != "GET" || req.URL.Path != "/hello.txt" || len(req.Header) != 0 {
			t.Errorf("%s: %+v %v", name, req, err)
		}
	}

	post := request("POST", "/v1/intents", "application/json", `{"a":1}`)
	req, err := decodeRequest(post)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(req.Body)
	if req.Method != "POST" || req.Header.Get("Content-Type") != "application/json" || string(body) != `{"a":1}` {
		t.Errorf("post: %+v %s", req, body)
	}

	withField := func(name, value string) []byte {
		m := appendVarint(nil, 0)
		for _, v := range []string{"GET", "https", "", "/"} {
			m = appendBytes(m, []byte(v))
		}
		return appendBytes(m, appendBytes(appendBytes(nil, []byte(name)), []byte(value)))
	}
	if _, err := decodeRequest(withField("accept", "*/*")); err != nil {
		t.Errorf("an unused field is not an error: %v", err)
	}
	for name, b := range map[string][]byte{
		"empty":                   nil,
		"a response":              unhex(t, "0140c8"),
		"indeterminate length":    append([]byte{2}, example[1:]...),
		"non-zero padding":        append(bytes.Clone(example), 0, 0, 1),
		"cut inside a field":      example[:40],
		"cut inside the body":     post[:len(post)-3],
		"length past the end":     unhex(t, "00ffffffffffffffff"),
		"path without a slash":    request("GET", "v1/info", "", ""),
		"bad method":              request("G T", "/", "", ""),
		"bad path":                request("GET", "/%zz", "", ""),
		"nameless field":          withField("", "x"),
		"an expectation":          withField("Expect", "100-continue"),
		"field without its value": append(withField("a", "")[:14], 2, 1, 'a'),
	} {
		if req, err := decodeRequest(b); err == nil {
			t.Errorf("%s: accepted as %s %s", name, req.Method, req.URL)
		}
	}
}

// request encodes what a wallet would: no trailers, no padding.
func request(method, path, contentType, body string) []byte {
	var fields []byte
	if contentType != "" {
		fields = appendBytes(appendBytes(nil, []byte("content-type")), []byte(contentType))
	}
	m := appendVarint(nil, 0)
	for _, v := range [][]byte{[]byte(method), []byte("https"), []byte("relay.example"), []byte(path), fields, []byte(body)} {
		m = appendBytes(m, v)
	}
	return m
}

const seed = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"

func TestParseKey(t *testing.T) {
	g, err := ParseKey(seed)
	if err != nil {
		t.Fatal(err)
	}
	again, _ := ParseKey(seed)
	other, _ := ParseKey(strings.Repeat("ab", 32))
	c := g.KeyConfig()
	if !bytes.Equal(c, again.KeyConfig()) || bytes.Equal(c, other.KeyConfig()) {
		t.Error("the same seed must give the same key, and another seed another key")
	}
	if len(c) != 1+2+65+2+4 || c[1] != 0 || c[2] != 0x10 || c[3] != 4 {
		t.Errorf("not a P-256 key configuration: %x", c)
	}
	for _, bad := range []string{"", "00", seed + "00", strings.Repeat("zz", 32), "0x" + seed} {
		if _, err := ParseKey(bad); err == nil || (len(bad) > 2 && strings.Contains(err.Error(), bad)) {
			t.Errorf("%q: %v (must fail without echoing the key)", bad, err)
		}
	}
}

// client seals requests as a wallet does and opens the answers.
type client struct{ pub hpke.PublicKey }

func (c client) seal(t *testing.T, g *Gateway, plain []byte) (sealed []byte, open func([]byte) ([]byte, error)) {
	t.Helper()
	enc, s, err := hpke.NewSender(c.pub, hpke.HKDFSHA256(), hpke.AES128GCM(), append([]byte("message/bhttp request\x00"), g.header...))
	if err != nil {
		t.Fatal(err)
	}
	ct, err := s.Seal(nil, plain)
	if err != nil {
		t.Fatal(err)
	}
	return append(append(bytes.Clone(g.header), enc...), ct...), func(answer []byte) ([]byte, error) {
		return openResponse(s, enc, answer)
	}
}

func post(h http.Handler, contentType string, body []byte) *httptest.ResponseRecorder {
	req := httptest.NewRequest("POST", "/v1/ohttp", bytes.NewReader(body))
	req.Header.Set("Content-Type", contentType)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestGateway(t *testing.T) {
	g, err := ParseKey(seed)
	if err != nil {
		t.Fatal(err)
	}
	served := 0
	h := g.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		served++
		body, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-Internal", "secret")
		if r.URL.Path == "/missing" {
			w.WriteHeader(http.StatusNotFound)
		}
		_, _ = io.WriteString(w, r.Method+" "+r.URL.Path+" "+r.Header.Get("Content-Type")+" "+string(body))
	}))
	c := client{g.key.PublicKey()}

	roundTrip := func(plain []byte) (status uint64, body string, size int) {
		t.Helper()
		sealed, open := c.seal(t, g, plain)
		res := post(h, RequestType, sealed)
		if res.Code != 200 || res.Header().Get("Content-Type") != ResponseType {
			t.Fatalf("outer answer: %d %s", res.Code, res.Header())
		}
		msg, err := open(res.Body.Bytes())
		if err != nil {
			t.Fatal(err)
		}
		if bytes.Contains(msg, []byte("secret")) {
			t.Fatal("only the content type of the API's header is passed on")
		}
		r := reader{b: msg}
		if r.varint() != 1 {
			t.Fatal("not a response of known length")
		}
		status = r.varint()
		r.section()
		body = string(r.section())
		return status, body, res.Body.Len()
	}

	s1, b1, n1 := roundTrip(request("POST", "/v1/intents", "application/json", `{"dir":0}`))
	s2, b2, n2 := roundTrip(request("GET", "/missing", "", ""))
	if s1 != 200 || b1 != `POST /v1/intents application/json {"dir":0}` || s2 != 404 || b2 != "GET /missing  " {
		t.Errorf("answers: %d %q, %d %q", s1, b1, s2, b2)
	}
	if n1 != n2 || n1 != keySize+block+16 {
		t.Errorf("answers of %d and %d bytes: their size must say nothing", n1, n2)
	}
	if s, _, _ := roundTrip([]byte{0xff}); s != 400 || served != 2 {
		t.Errorf("a malformed message gets a sealed 400 and never reaches the API: %d, served %d", s, served)
	}

	sealed, _ := c.seal(t, g, request("GET", "/", "", ""))
	damaged := bytes.Clone(sealed)
	damaged[len(damaged)-1] ^= 1
	otherSuite := bytes.Clone(sealed)
	otherSuite[6] = 3 // ChaCha20-Poly1305
	badPoint := bytes.Clone(sealed)
	badPoint[headerSize+10] ^= 1
	stranger, _ := ParseKey(strings.Repeat("ab", 32))
	toStranger, _ := client{stranger.key.PublicKey()}.seal(t, stranger, request("GET", "/", "", ""))
	forgedID := append(bytes.Clone(g.header), toStranger[headerSize:]...)
	for name, tc := range map[string]struct {
		contentType string
		body        []byte
		status      int
	}{
		"clear JSON":             {"application/json", []byte(`{"dir":0}`), http.StatusUnsupportedMediaType},
		"clear JSON, mislabeled": {RequestType, []byte(`{"dir":0}`), http.StatusBadRequest},
		"damaged":                {RequestType, damaged, http.StatusBadRequest},
		"another suite":          {RequestType, otherSuite, http.StatusBadRequest},
		"not a curve point":      {RequestType, badPoint, http.StatusBadRequest},
		"another relay's key":    {RequestType, toStranger, http.StatusBadRequest},
		"another key, our id":    {RequestType, forgedID, http.StatusBadRequest},
		"header only":            {RequestType, g.header, http.StatusBadRequest},
		"too large":              {RequestType, make([]byte, maxRequest+1), http.StatusRequestEntityTooLarge},
	} {
		if res := post(h, tc.contentType, tc.body); res.Code != tc.status || res.Header().Get("Content-Type") == ResponseType {
			t.Errorf("%s: %d, want %d", name, res.Code, tc.status)
		}
	}
	if served != 2 {
		t.Errorf("a request that was not opened reached the API (%d)", served)
	}
}

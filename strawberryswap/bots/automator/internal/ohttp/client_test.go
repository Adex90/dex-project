package ohttp

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/hpke"
	"crypto/sha256"
)

// openResponse is the wallet's side of sealResponse.
func openResponse(s *hpke.Sender, enc, answer []byte) ([]byte, error) {
	secret, err := s.Export("message/bhttp response", keySize)
	if err != nil {
		return nil, err
	}
	nonce, ct := answer[:keySize], answer[keySize:]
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
	return aead.Open(nil, iv, ct, nil)
}

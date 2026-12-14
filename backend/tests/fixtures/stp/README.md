# PKI de prueba para STP y el cliente HTTPS

**Solo para pruebas.** Ninguna de estas llaves o certificados identifica a
nadie ni sirve fuera de `cargo test`: se generaron con OpenSSL para este
repositorio y la contraseña de las llaves cifradas es pública (`12345678`, la
misma de los ejemplos del SDK de STP).

Todo está en DER (binario). El repositorio no guarda llaves en PEM: las pruebas
arman el PEM en memoria (`spei::stp::fixtures::pem`, `tests/https.rs`), de modo
que el escaneo de secretos del CI no encuentre encabezados de llave privada.

| Archivo | Qué es | Lo usan |
|---|---|---|
| `ca.der` | CA de pruebas (EC P-256) que firma los demás certificados | `tests/https.rs` (raíz de confianza y verificación del cliente) |
| `servidor.der`, `servidor-llave.der` | Servidor HTTPS de pruebas (`localhost`, `127.0.0.1`); su llave es PKCS#8 **sin cifrar** | `tests/https.rs` |
| `stp-llave-3des.der` | Llave RSA 2048 de "STP", PKCS#8 cifrado como el de STP (PBKDF2-SHA1 + 3DES) | `src/spei/stp.rs`, `src/config.rs` |
| `stp-llave-aes.der` | La misma llave, cifrada como OpenSSL 3 (PBKDF2-SHA256 + AES-256-CBC) | `src/spei/stp.rs`, `tests/https.rs` |
| `stp-certificado.der` | Certificado de cliente (mTLS) de esa llave | `src/spei/stp.rs`, `src/config.rs`, `tests/https.rs` |
| `otro-certificado.der` | Certificado de **otra** llave (no corresponde a la de STP) | `src/spei/stp.rs` |
| `stp-llave-1024.der` | RSA 1024 (como la de los ejemplos de STP): `ring` la rechaza | `src/spei/stp.rs` |

La firma de referencia de `src/spei/stp.rs` (`FIRMA_OPENSSL`) es
`openssl dgst -sha256 -sign` de la cadena original del ejemplo del SDK con la
llave de `stp-llave-*.der`. Si se regeneran las llaves, hay que regenerar esa
firma también.

## Regenerarlas

En un directorio vacío fuera del repositorio (las llaves en PEM se quedan ahí):

```bash
set -euo pipefail
PASS=12345678; dias=36500
# CA de pruebas.
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out ca-llave.pem
openssl req -x509 -new -key ca-llave.pem -sha256 -days $dias -subj "/CN=Synthetic Capital CA de pruebas" \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" -out ca.pem
# Servidor HTTPS de pruebas.
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out servidor-llave.pem
openssl req -new -key servidor-llave.pem -subj "/CN=localhost" -out servidor.csr
printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n' > servidor.ext
openssl x509 -req -in servidor.csr -CA ca.pem -CAkey ca-llave.pem -CAcreateserial -sha256 -days $dias -extfile servidor.ext -out servidor.pem
# Llave de STP de pruebas (RSA 2048), cifrada de las dos maneras.
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out stp-llave.pem
openssl pkcs8 -topk8 -in stp-llave.pem -v2 des3 -v2prf hmacWithSHA1 -passout pass:$PASS -outform DER -out stp-llave-3des.der
openssl pkcs8 -topk8 -in stp-llave.pem -v2 aes-256-cbc -v2prf hmacWithSHA256 -passout pass:$PASS -outform DER -out stp-llave-aes.der
openssl req -new -key stp-llave.pem -subj "/CN=TAMIZI pruebas" -out stp.csr
printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\n' > cliente.ext
openssl x509 -req -in stp.csr -CA ca.pem -CAkey ca-llave.pem -CAcreateserial -sha256 -days $dias -extfile cliente.ext -out stp-certificado.pem
# Otro certificado, de otra llave.
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out otra-llave.pem
openssl req -new -key otra-llave.pem -subj "/CN=otra llave" -out otra.csr
openssl x509 -req -in otra.csr -CA ca.pem -CAkey ca-llave.pem -CAcreateserial -sha256 -days $dias -extfile cliente.ext -out otro-certificado.pem
# RSA 1024 (debe rechazarse).
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:1024 -out rsa1024.pem
openssl pkcs8 -topk8 -in rsa1024.pem -v2 des3 -v2prf hmacWithSHA1 -passout pass:$PASS -outform DER -out stp-llave-1024.der
# A DER.
openssl x509 -in ca.pem -outform DER -out ca.der
openssl x509 -in servidor.pem -outform DER -out servidor.der
openssl pkcs8 -topk8 -nocrypt -in servidor-llave.pem -outform DER -out servidor-llave.der
openssl x509 -in stp-certificado.pem -outform DER -out stp-certificado.der
openssl x509 -in otro-certificado.pem -outform DER -out otro-certificado.der
# Firma de referencia (FIRMA_OPENSSL en src/spei/stp.rs).
printf '%s' '||40072|TAMIZI|||CR1564969083|90646|1.20|1|40||646180110400000007||40|Ricardo Sanchez|072691004495711499|ND||||||Prueba||||||5273144||T||3|0|||' \
  | openssl dgst -sha256 -sign stp-llave.pem | base64 -w0
```

Después, copiar solo los `.der` listados arriba a este directorio.

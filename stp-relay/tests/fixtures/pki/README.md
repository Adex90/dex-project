# PKI de prueba del relay

**Solo para pruebas.** Ninguna de estas llaves o certificados identifica a nadie
ni sirve fuera de `cargo test`: se generaron con OpenSSL para este repositorio.
Todo está en DER (binario), con las llaves en PKCS#8 sin cifrar: el repositorio
no guarda llaves en PEM y las pruebas arman el PEM en memoria
(`tests/relay/comun.rs`).

| Archivo | Qué es |
|---|---|
| `ca.der` | CA de pruebas (EC P-256): firma `servidor` y `cliente` |
| `servidor.der`, `servidor-llave.der` | Servidor TLS de `localhost` y `127.0.0.1`: el relay, o el backend con `https://` |
| `cliente.der`, `cliente-llave.der` | Certificado de cliente de "STP" (mTLS) |
| `otra-ca.der` | Una CA en la que el relay no confía |
| `ajeno.der`, `ajeno-llave.der` | Un certificado de cliente de esa otra CA: el relay lo rechaza |

## Regenerarla

En un directorio vacío fuera del repositorio:

```bash
set -euo pipefail
dias=36500
ca() {   # archivo, nombre
  openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1-llave.pem"
  openssl req -x509 -new -key "$1-llave.pem" -sha256 -days $dias -subj "/CN=$2" \
    -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" -out "$1.pem"
  openssl x509 -in "$1.pem" -outform DER -out "$1.der"
}
hoja() { # archivo, nombre, CA, extensiones
  openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1-llave.pem"
  openssl req -new -key "$1-llave.pem" -subj "/CN=$2" -out "$1.csr"
  printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\n%b\n' "$4" > "$1.ext"
  openssl x509 -req -in "$1.csr" -CA "$3.pem" -CAkey "$3-llave.pem" -CAcreateserial -sha256 -days $dias \
    -extfile "$1.ext" -out "$1.pem"
  openssl x509 -in "$1.pem" -outform DER -out "$1.der"
  openssl pkcs8 -topk8 -nocrypt -in "$1-llave.pem" -outform DER -out "$1-llave.der"
}
ca ca "CA de pruebas del relay"
ca otra-ca "Otra CA de pruebas"
hoja servidor localhost ca 'extendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost,IP:127.0.0.1'
hoja cliente "STP de pruebas" ca 'extendedKeyUsage=clientAuth'
hoja ajeno "cliente ajeno" otra-ca 'extendedKeyUsage=clientAuth'
```

Después, copiar solo los `.der` de la tabla a este directorio.

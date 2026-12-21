# Notificaciones de ejemplo

`notificaciones.json` es el contrato del webhook visto desde los dos lados:

- `stp-relay/tests/relay/` comprueba que el relay reenvía cada `cuerpo` byte por
  byte, que devuelve la respuesta sin cambios y que su bitácora señala el campo de
  `discrepancia`;
- `backend/tests/relay_stp.rs` firma los mismos cuerpos con el código del relay y se
  los manda, en orden, al backend real con una base de datos: `http` y `respuesta`
  (los campos que se comparan) son lo que contesta, y `cuarentena` dice si el cuerpo
  original queda guardado como evidencia.

Son ejemplos de lo que el **backend acepta**, no capturas de STP: STP no publica el
formato de sus notificaciones (`DEPLOYMENT.md` §10.15). `campoDesconocido` está para
probar que un campo de más no estorba. Las marcas `@...@` se sustituyen en cada
prueba (la fecha de hoy, una CLABE, la clave de rastreo de una orden...).

`pki/` es la PKI de prueba del TLS y el mTLS.

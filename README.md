# Servidor del Portal de ventas Mi Alegría

Entrega el portal y las ventas solo a quien tiene cuenta. Se publica solo en Cloudflare con cada cambio en `main`.

- `index.js`: cuentas, sesiones de 7 días, datos y preguntas a Claude.
- El portal y las ventas están en la base D1, no en este repositorio.
- Secretos, solo en Cloudflare: `ANTHROPIC_API_KEY` y `CODIGO_DUENO`.
- `CODIGO_DUENO` sirve para crear la cuenta del dueño o recuperarla.
- Las contraseñas no llegan al servidor: el navegador manda el resultado de 600,000 vueltas de PBKDF2.
- `/robot`: por aquí el robot de la oficina deja las ventas, con una llave que solo permite escribir. Se crea y se borra en el portal.

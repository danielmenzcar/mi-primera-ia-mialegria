# Servidor de Mi Primera IA Mi Alegría

Guarda la clave de Claude fuera de la página, revisa quién entra y pone topes de gasto. No guarda preguntas ni respuestas.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/danielmenzcar/mi-primer-programa-de-mialegria/tree/main/servidor)

Al instalarlo pide dos datos secretos:

- `ANTHROPIC_API_KEY`: la clave de la API de Claude.
- `CODIGO_DUENO`: un código inventado de 16 letras y números o más. Con él se entra a dar acceso a las personas.

**Nunca pongas esos datos en este repositorio.** Van solo en Cloudflare.

Topes: 60 dólares al mes (`TOPE_USD_MES`) y 150 consultas al día por persona (`CONSULTAS_DIA`). Al llegar al tope, deja de contestar.

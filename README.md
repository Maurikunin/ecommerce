# Tablero de ventas (Randers / Bebesit)

| Carpeta o archivo | Qué es |
|---|---|
| `src/index.js`, `wrangler.toml`, `package.json` | Servidor "Ventas Randers" (Cloudflare Worker): ventas de Mercado Libre, pedidos de VTEX y publicaciones con SKU y % de financiación. Se publica solo en Cloudflare con cada cambio. |
| `LEEME.md` | Guía de puesta en marcha paso a paso. |
| `REGLAS.md` | Reglas de negocio del tablero. |
| `tablero/tablero.html` | Copia del código del Tablero de ventas, para tener el historial. El tablero se usa desde Claude. |

Las claves (Secret Key de Mercado Libre, App Token de VTEX, MCP_KEY) nunca van en este repositorio: se cargan solo como secretos en Cloudflare.

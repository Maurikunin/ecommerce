# Conector "Ventas Randers": guía de puesta en marcha

Este servidor trae las ventas de Mercado Libre, los pedidos de la tienda VTEX (Tienda Randers) y las publicaciones de Mercado Libre con sus SKU y su % de financiación, y se los pasa al **Tablero de ventas** a través de un conector de Claude.

Funciona en Cloudflare (gratis) y se actualiza solo desde GitHub: cada cambio que Claude sube al repositorio se publica sin que tengas que hacer nada.

Se configura una sola vez, todo desde el navegador, en unos 40 minutos. No hace falta instalar nada ni usar la terminal.

> **Importante:** nunca pegues en un chat el Secret Key de Mercado Libre, el App Token de VTEX ni tu MCP_KEY. Solo se cargan en Cloudflare, en el paso 5.

---

## Lo que necesitás

- **GitHub:** el repositorio privado de este proyecto, que ya tiene todo el código.
- **Mercado Libre:** tu aplicación (developers.mercadolibre.com.ar → Mis aplicaciones), con su **App ID** y su **Secret Key**.
- **VTEX:** acceso de administrador al Admin de la tienda.
- **Gestor de contraseñas:** para generar y guardar una clave nueva. Sirve el de Google, el de Apple, 1Password o el que uses.

## 1. VTEX: crear una clave de solo lectura

1. **Crear el rol:** en el Admin de VTEX, andá a **Configuración de la cuenta → Roles → Crear rol**.
   - Nombre: `Tablero de ventas (solo lectura)`.
   - En el producto **OMS**, marcá **View order** y **List orders**. No marques nada más: así la clave no puede modificar ni cancelar pedidos.
   - Guardá.
2. **Generar la clave:** andá a **Configuración de la cuenta → Claves de API → Generar clave**.
   - Nombre: `Tablero de ventas`.
   - Asignale el rol del punto anterior.
   - VTEX te muestra el **App Key** y el **App Token**. El token se ve una sola vez: guardalo en tu gestor de contraseñas.
3. **Anotar la cuenta:** el **nombre de la cuenta VTEX** es lo que aparece antes de `.myvtex.com` en la dirección del Admin.

## 2. Cloudflare: crear la cuenta y el espacio de guardado

1. Creá una cuenta gratuita en https://dash.cloudflare.com/sign-up (o entrá con la que tengas).
2. En el menú de la izquierda, andá a **Storage & databases → KV**. Tocá **Create**, ponele de nombre `ventas-randers` y creálo.
3. En la lista de KV aparece su **ID** (una cadena larga de letras y números). Copialo.

## 3. Pasarle a Claude tres datos (no son secretos)

Pasale a Claude en el chat:

- el **ID del KV** del paso 2;
- el **App ID** de tu aplicación de Mercado Libre (el número, no el Secret Key);
- el **nombre de la cuenta VTEX** del paso 1.

Claude los carga en `wrangler.toml` y los sube al repositorio. Esperá a que te confirme antes de seguir.

## 4. Cloudflare: crear el servidor desde GitHub

1. En Cloudflare, andá a **Workers & Pages** y tocá **Create application**.
2. Elegí **Import a repository** y tocá **Get started**.
3. La primera vez te pide conectar GitHub: autorizá a Cloudflare y dale acceso a este repositorio.
4. Elegí el repositorio del proyecto.
5. En la configuración:
   - **Project name:** `ecommerce`. Tiene que ser exactamente el mismo `name` que figura en `wrangler.toml`.
   - **Build command:** vacío.
   - **Deploy command:** `npx wrangler deploy` (viene así por defecto).
6. Tocá **Save and Deploy** y esperá a que termine.
7. La dirección del servidor aparece en la página del Worker, parecida a `https://ecommerce.TU-USUARIO.workers.dev`. De acá en adelante la llamamos **TU_URL**.

## 5. Cloudflare: cargar los secretos

1. **Generar la MCP_KEY:** en tu gestor de contraseñas, generá una clave nueva de 40 caracteres, solo letras y números, y guardala como "MCP_KEY tablero".
2. **Cargar los cuatro secretos:** en el Worker `ecommerce`, andá a **Settings → Variables and Secrets** y tocá **Add**. Cargá estos cuatro, cada uno con **Type: Secret**:

   | Nombre | Valor |
   |---|---|
   | `ML_CLIENT_SECRET` | el **Secret Key** de tu aplicación de Mercado Libre |
   | `VTEX_APP_KEY` | el **App Key** de VTEX |
   | `VTEX_APP_TOKEN` | el **App Token** de VTEX |
   | `MCP_KEY` | la clave que generaste recién |

3. Tocá **Deploy** para que se apliquen.

Los secretos quedan solo en Cloudflare. No están en GitHub y Claude no los ve.

## 6. Mercado Libre: configurar la aplicación

En developers.mercadolibre.com.ar → Mis aplicaciones → tu aplicación → Editar:

- **URI de redirect:** `TU_URL/auth/callback`, exacta y con `https`.
- **Scopes:** lectura (`read`) y **acceso offline** (`offline_access`). Sin `offline_access` el permiso se vence a las 6 horas.
- **Permisos o tópicos:** **ventas u órdenes**, **envíos**, **publicaciones / ítems** y **publicidad** (para los KPIs de Mercado Ads). Si agregás un permiso después de autorizar, repetí el paso 7.
- **PKCE:** desactivado.

Guardá los cambios.

## 7. Autorizar tu cuenta de Mercado Libre y revisar

1. Con tu cuenta de vendedor ya iniciada en Mercado Libre, abrí en el navegador:

   `TU_URL/auth/start?k=TU_MCP_KEY`

   Aceptá el permiso. Tiene que aparecer **"Cuenta conectada"**.

2. Abrí `TU_URL`. Tienen que verse los dos tildes: ✅ Mercado Libre y ✅ VTEX.

## 8. Agregar el conector en Claude

En claude.ai → **Configuración → Conectores → Agregar conector personalizado**:

- **Nombre:** `Ventas Randers`, exactamente así: el tablero lo busca por ese nombre.
- **URL:** `TU_URL/mcp/TU_MCP_KEY`
- Dejá vacíos los campos de OAuth.

## 8 bis. Tiendanube (Tienda Bebesit)

1. **Crear la aplicación a medida:** en el admin de Tiendanube, entrá a **Aplicaciones a medida → Crear aplicación a medida**.
   - Nombre: `Tablero de ventas`.
   - En **Perfiles de acceso**, marcá solo **Pedidos**.
   - Guardá.
2. **Copiar el token:** abrí el token, tocá **Revelar** y después **Copiar**. Se ve una sola vez.
3. **Cargarlo en Cloudflare:** en el Worker **ecommerce**, andá a **Configuración → Variables y secretos** y agregá `TN_ACCESS_TOKEN` con **Tipo: Secreto**. Después tocá **Implementar**.
4. **ID de la tienda:** ya está cargado en `wrangler.toml` (`TN_STORE_ID`).

## 9. Usarlo en el tablero

1. Abrí el **Tablero de ventas**. En **Fuentes de datos** vas a ver tres botones: **Traer ventas nuevas** (Mercado Libre), **Traer pedidos nuevos** (Tienda Randers) y **Actualizar publicaciones** (MLA, SKU y cuotas).
2. Tocá cada uno una vez. La primera vez Claude te pide permiso para que la página use el conector: aceptalo.
   - **Tienda Randers:** la primera vez trae todo el historial, de a 15 días, y puede tardar varios minutos. Si se corta, lo traído queda guardado y sigue desde ahí.
   - **Publicaciones:** trae todas las activas y pausadas con sus SKU y el % de financiación de cada uno. El tablero lo traduce a cuotas con la **Tabla de cuotas**, que podés editar cuando Mercado Libre cambie los porcentajes.
3. Desde ahí se actualiza todo solo al abrir el tablero: ventas y pedidos como mucho cada 30 minutos, publicaciones una vez por día.

---

## Actualizaciones

Cuando Claude cambia el servidor, sube el cambio al repositorio y Cloudflare lo publica solo en uno o dos minutos. El estado se ve en el Worker, en **Deployments**.

Si el cambio suma una herramienta nueva al conector, en Claude andá a **Configuración → Conectores → Ventas Randers** y actualizá la lista de herramientas (o quitá y volvé a agregar el conector).

## Privacidad

De cada venta el servidor devuelve solo producto, SKU, cantidades, importes, estado, tipo de envío y provincia, localidad y código postal de entrega. Nunca devuelve nombres, emails, teléfonos, documentos ni la calle de los clientes.

## Seguridad

- **La URL del conector es la llave:** cualquiera que tenga `TU_URL/mcp/TU_MCP_KEY` puede leer tus ventas. No la compartas.
- **Si se filtra la MCP_KEY:**
  1. Generá una nueva.
  2. Reemplazala en **Settings → Variables and Secrets**.
  3. Actualizá la URL del conector en Claude.
- **Si se filtra el App Token de VTEX:**
  1. Renovalo en Claves de API.
  2. Reemplazá `VTEX_APP_TOKEN` en Cloudflare.

## Si algo falla

| Mensaje | Qué hacer |
|---|---|
| El despliegue falla con "name mismatch" | El nombre del Worker en Cloudflare tiene que ser igual al `name` de `wrangler.toml` (`ecommerce`). |
| "La cuenta de Mercado Libre todavía no está autorizada" | Repetí el paso 7. |
| "Mercado Libre rechazó el token: invalid_grant" | El permiso venció o se revocó: repetí el paso 7. |
| "redirect_uri mismatch" al autorizar | La URI del paso 6 no coincide exacta con `TU_URL/auth/callback`. |
| "Mercado Libre respondió 403" | A la aplicación le falta algún permiso del paso 6. |
| "VTEX respondió 401/403" | Revisá el rol del paso 1 y los secretos `VTEX_APP_KEY` y `VTEX_APP_TOKEN`. |
| "Falta VTEX_ACCOUNT" | Falta el paso 3: pasale el nombre de la cuenta a Claude. |
| El tablero dice "Falta agregar el conector" | El conector en Claude tiene que llamarse exactamente `Ventas Randers`. |
| Una publicación no trae el % de financiación | Pedile a Claude que use `diagnostico_publicacion` con ese MLA para ver dónde lo informa Mercado Libre. |

## Pauta: Google Ads, Analytics y Meta

Todo es de solo lectura. Las claves van únicamente como **Secreto** en Cloudflare.

**Google (Ads + Analytics, una sola clave)**
1. En console.cloud.google.com creá un proyecto y habilitá **Google Ads API** y **Google Analytics Data API**.
2. En la página "Descripción general" de Google Ads API pedí acceso **Explorer** (el de prueba no lee cuentas reales).
3. IAM y administración → Cuentas de servicio → Crear. En Claves → Agregar clave → JSON. Se descarga un archivo.
4. En Google Ads → Administrador → Acceso y seguridad → **+**: agregá el email de la cuenta de servicio con **Solo lectura**.
5. En Analytics → Administrar → Administración de accesos a la propiedad: agregá el mismo email como **Lector**, en cada propiedad.
6. En Cloudflare, secreto `GOOGLE_SA_KEY` = contenido completo del archivo JSON.

**Meta**
1. En developers.facebook.com creá una app de tipo empresa, dentro del portfolio comercial de la cuenta publicitaria.
2. Configuración del negocio → Usuarios del sistema → Agregar (rol Empleado). Asignale la app y la cuenta publicitaria (ver rendimiento).
3. Generar token: elegí la app y solo el permiso `ads_read`.
4. En Cloudflare, secreto `META_ACCESS_TOKEN` = el token.

**Números de cuenta (no son secretos):** `GOOGLE_ADS_CUSTOMER_ID`, `GOOGLE_ADS_LOGIN_ID` (solo si hay cuenta administradora), `META_AD_ACCOUNT_ID` y `GA4_PROPIEDADES` ("Randers:123,Bebesit:456").

**Analytics sin ser administrador (con tu propio usuario)**
1. Google Cloud → Google Auth Platform: público **Interno**.
2. Clientes → Crear cliente → **Aplicación web**, con URI de redireccionamiento `TU_URL/auth/google/callback`.
3. En Cloudflare, secretos `GOOGLE_CLIENT_ID` y `GOOGLE_CLIENT_SECRET`.
4. Abrí `TU_URL/auth/google/start?k=TU_MCP_KEY` con el usuario que ve Analytics y aceptá.

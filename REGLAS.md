# Reglas de negocio del Tablero de ventas

## Fuentes por canal
- **Mercado Libre:** solo del reporte "Ventas AR" o de la API. Las filas de Mercado Libre del Excel de Pedidos se ignoran.
- **Tienda Randers (VTEX):** de la API de VTEX en el período que esta cubre; antes, del Excel de Pedidos.
- **Demás canales:** del Excel de Pedidos.
- **Nombres:** Vtex → "Tienda Randers"; Tienda Nube → "Tienda Bebesit".

## Tipos de envío
- **Mercado Envíos:** "Colecta de Mercado Envíos", "Mercado Envíos (sin detalle)".
- **Envío a tu cuenta:** "Sin forma de entrega", "Prioritario", "Sin dato de envío", "Transportista OCA LOG", envío propio, vacío.
- **EnvioPack:** "Envio a domicilio Estándar", "Retiro en sucursal Urbano", "Envio-Pack", "Punto de retiro" (Tiendanube) y todo lo que termina en "(Urbano)".
- **Retiro CD514:** "Randers Point La Plata", "Retiro Sucursal Randers La Plata", "Bebesit Argentrade… Ringuelet", "pickup-point".
- **Southpost:** queda aparte.
- En el reporte de Mercado Libre, solo las filas hijas de un "Paquete de N productos" heredan envío y ubicación del paquete.

## Qué se cuenta
- **No se cargan:** pedidos cancelados ni con pago no aprobado (Refunded, Rejected, Cancelled, ChargedBack, Pending), salvo devoluciones.
- **"Abierto" con pago aprobado:** se cuenta, sin importar la antigüedad.
- **Devolución en Pedidos:** entrega Returned, InReturn o ToBeReturned, o pago Refunded con entrega Done o InTransit.
- **Devolución en Mercado Libre:** estado con devolución, devuelto, devolvieron, reembolso al comprador, reembolsamos o no entregad.
- **Devolución en VTEX:** hoy no se registran en VTEX; falta definir cómo mostrarlas.
- **Cancelada en Mercado Libre:** cancelad, cancelaste, paquete cancelado o no despaches.

## Sin duplicados
- **Claves de línea:**
  - Mercado Libre: venta + SKU + MLA.
  - Pedidos: Nro Pedido + SKU + aparición.
  - VTEX: orderId + SKU + aparición.
- **Al volver a cargar:** se actualiza la línea existente. Nunca se borra una ubicación que ya estaba.
- **Mercado Libre por API:** si la venta vino del reporte, la API solo cambia su estado cuando pasa a cancelada o devuelta, y mantiene el envío del reporte.

## Cuotas
- **Origen:** el % de financiación de cada publicación o SKU viene de la API de Mercado Libre y se traduce con la Tabla de cuotas editable. Valores iniciales:

  | % de financiación | Cuotas |
  |---|---|
  | 0% | 1x |
  | 8,5% | 3x |
  | 12,9% | 6x |
  | 17,3% | 9x |
  | 20,8% | 12x |

- **Coincidencia:** se toma la fila más cercana, con hasta 0,5 puntos de diferencia.
- **Respaldo:** el archivo MLA_SKU_CUOTA se usa solo para las publicaciones que la API no trae.

## Métricas
- **% del total:** ingresos de la fila sobre el total de la vista filtrada.
- **% devoluciones:** unidades devueltas sobre unidades vendidas más devueltas.
- **Proyección:** 0,6 × promedio diario de los últimos 28 días + 0,4 × promedio de los últimos 90, sin días de eventos, más el aumento medido en eventos anteriores.

## Privacidad
- **Ubicación:** solo provincia, localidad y código postal.
- **Nunca se guardan:** nombres, emails, teléfonos, documentos ni calles.

## Correo por canal cuando el Excel viene vacío
- ICBC Store: EnvioPack.
- Tienda BNA y Banco Comafi: Southpost.
- La ubicación que falta se completa con los reportes de EnvíoPack, cruzando por Id Venta del Canal (solo provincia y zona; nunca nombre, teléfono ni calle).

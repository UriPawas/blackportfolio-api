"""Contenido de los correos transaccionales de Portify (recuperacion de cuenta).

Solo funciones puras: reciben los datos y devuelven (asunto, texto, html). No envian nada (eso lo hace `_send_email`
de api.py), asi que se prueban sin red ni SMTP.

Criterios, pensados para que lleguen a la bandeja y no a spam:
- multipart/alternative: texto plano + HTML. Un correo solo de texto con una URL larga pesa mas en los filtros.
- Un solo enlace por correo y sin imagenes remotas ni pixeles de rastreo: lo unico que se pide es hacer clic en el boton.
- Asunto corto y descriptivo, sin signos de exclamacion ni mayusculas sostenidas.
- Dice por que lo recibes y que hacer si no fuiste tu.
"""
from html import escape

MARCA = "Portify"
SITIO = "https://portify.lat"

_FUENTE = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif"


def _html(titulo: str, parrafos: list[str], boton: tuple[str, str] | None, motivo: str, nota_enlace: str = "") -> str:
    """Plantilla unica: tarjeta blanca de 520 px sobre fondo gris, tablas y estilos en linea (lo que soportan los clientes de correo)."""
    cuerpo = "".join(
        f'<p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#3f3f46">{p}</p>' for p in parrafos
    )
    bloque_boton = ""
    if boton:
        etiqueta, url = boton
        u = escape(url, quote=True)
        bloque_boton = (
            '<table role="presentation" cellpadding="0" cellspacing="0" style="margin:24px 0 20px"><tr>'
            f'<td style="border-radius:10px;background:#18181b"><a href="{u}" '
            'style="display:inline-block;padding:13px 26px;font-size:15px;font-weight:600;color:#ffffff;'
            f'text-decoration:none;border-radius:10px;font-family:{_FUENTE}">{escape(etiqueta)}</a></td></tr></table>'
            f'<p style="margin:0 0 6px;font-size:13px;line-height:1.5;color:#71717a">{nota_enlace or "Si el botón no funciona, copia y pega este enlace en tu navegador:"}</p>'
            f'<p style="margin:0 0 20px;font-size:12px;line-height:1.5;color:#52525b;word-break:break-all;'
            f"font-family:ui-monospace,Menlo,Consolas,monospace\">{escape(url)}</p>"
        )
    return (
        '<!DOCTYPE html><html lang="es"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width,initial-scale=1">'
        '<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light">'
        f"<title>{escape(titulo)}</title></head>"
        f'<body style="margin:0;padding:0;background:#f4f4f5;font-family:{_FUENTE}">'
        # Texto de vista previa (lo que se ve junto al asunto en la bandeja)
        f'<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">{escape(titulo)}</div>'
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:32px 12px"><tr><td align="center">'
        '<table role="presentation" width="520" cellpadding="0" cellspacing="0" '
        'style="width:100%;max-width:520px;background:#ffffff;border:1px solid #e4e4e7;border-radius:16px">'
        '<tr><td style="padding:32px 32px 8px">'
        f'<div style="font-size:18px;font-weight:700;letter-spacing:-0.01em;color:#18181b;font-family:{_FUENTE}">'
        '<span style="color:#6366f1">&#9679;</span>&nbsp;Portify</div></td></tr>'
        '<tr><td style="padding:8px 32px 8px">'
        f'<h1 style="margin:0 0 16px;font-size:22px;line-height:1.25;letter-spacing:-0.02em;color:#18181b;font-family:{_FUENTE}">{escape(titulo)}</h1>'
        f"{cuerpo}{bloque_boton}</td></tr>"
        '<tr><td style="padding:16px 32px 28px;border-top:1px solid #f4f4f5">'
        f'<p style="margin:0 0 6px;font-size:12px;line-height:1.5;color:#71717a">{escape(motivo)}</p>'
        f'<p style="margin:0;font-size:12px;line-height:1.5;color:#a1a1aa">{MARCA} &middot; Monitoreo y an&aacute;lisis de inversiones &middot; '
        f'<a href="{SITIO}" style="color:#a1a1aa">portify.lat</a></p>'
        "</td></tr></table></td></tr></table></body></html>"
    )


def _texto(titulo: str, parrafos: list[str], url: str | None, motivo: str) -> str:
    partes = [titulo, "", *parrafos]
    if url:
        partes += ["", url]
    partes += ["", "--", motivo, f"{MARCA} - {SITIO}", ""]
    return "\n".join(partes)


def recuperar_2fa(enlace: str) -> tuple[str, str, str]:
    """Quien perdio su autenticador: enlace para restablecer la verificacion en dos pasos (30 minutos, un solo uso)."""
    asunto = "Restablece tu verificación en dos pasos"
    titulo = "Restablece tu verificación en dos pasos"
    parrafos = [
        "Pediste restablecer la verificación en dos pasos de tu cuenta de Portify porque perdiste el acceso a tu app autenticadora.",
        "Abre el enlace, inicia sesión con tu contraseña y configura un autenticador nuevo. El enlace sirve una sola vez y caduca en 30 minutos.",
    ]
    motivo = ("Recibes este correo porque alguien pidió restablecer la verificación en dos pasos de tu cuenta. "
              "Si no fuiste tú, ignóralo: el enlace solo sirve a quien ya inició sesión en tu cuenta. Si crees que alguien más tiene acceso a ella o a tu correo, cambia tu contraseña "
              "y escríbenos: tras cambiarla, el restablecimiento del segundo factor queda bloqueado 24 horas.")
    return asunto, _texto(titulo, parrafos, enlace, motivo), _html(titulo, parrafos, ("Restablecer verificación", enlace), motivo)


def aviso_2fa_restablecido() -> tuple[str, str, str]:
    """Aviso al dueño de que su verificacion en dos pasos se restablecio (si no fue el, se entera)."""
    asunto = "Se restableció tu verificación en dos pasos"
    titulo = "Se restableció tu verificación en dos pasos"
    parrafos = [
        "La verificación en dos pasos de tu cuenta de Portify se restableció: el autenticador anterior ya no sirve y se te pedirá configurar uno nuevo.",
        "Si no fuiste tú, cambia tu contraseña de inmediato desde «¿Olvidaste tu contraseña?» en la pantalla de acceso.",
    ]
    motivo = "Recibes este correo como aviso de seguridad de tu cuenta."
    return asunto, _texto(titulo, parrafos, None, motivo), _html(titulo, parrafos, None, motivo)


def restablecer_password(enlace: str) -> tuple[str, str, str]:
    """Quien olvido su contrasena: enlace (de un solo uso) a la pagina propia donde crea una nueva."""
    asunto = "Crea una contraseña nueva"
    titulo = "Crea una contraseña nueva"
    parrafos = [
        "Recibimos una solicitud para restablecer la contraseña de tu cuenta de Portify.",
        "Abre el enlace y elige una contraseña nueva. El enlace sirve una sola vez y caduca en una hora. "
        "Después de cambiarla, iniciarás sesión con la nueva y, si tienes la verificación en dos pasos, se te pedirá tu código como siempre.",
    ]
    motivo = ("Recibes este correo porque alguien pidió restablecer la contraseña de esta cuenta. "
              "Si no fuiste tú, ignóralo: tu contraseña actual no cambia hasta que abras el enlace y elijas una nueva.")
    return asunto, _texto(titulo, parrafos, enlace, motivo), _html(titulo, parrafos, ("Crear contraseña nueva", enlace), motivo)


def cuenta_google(url_login: str) -> tuple[str, str, str]:
    """Pidieron restablecer la contrasena de una cuenta que entra SOLO con Google: no hay contrasena que restablecer."""
    asunto = "Tu cuenta de Portify entra con Google"
    titulo = "Tu cuenta entra con Google"
    parrafos = [
        "Alguien pidió restablecer la contraseña de esta cuenta, pero tu cuenta de Portify no usa contraseña: entras con tu cuenta de Google.",
        "Para entrar, abre Portify y pulsa «Continuar con Google». Si perdiste el acceso a tu cuenta de Google, recupérala desde Google; Portify no puede hacerlo por ti.",
    ]
    motivo = "Recibes este correo porque alguien escribió tu dirección en «¿Olvidaste tu contraseña?». Si no fuiste tú, ignóralo: no se cambió nada."
    return asunto, _texto(titulo, parrafos, url_login, motivo), _html(
        titulo, parrafos, ("Ir a Portify", url_login), motivo, nota_enlace="Si el botón no funciona, copia y pega este enlace:")

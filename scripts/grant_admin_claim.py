"""Concede o retira el custom claim `admin: true` de una cuenta de Firebase.

El claim es la forma de reconocer a un administrador sin escribir su correo en el código: solo el
Admin SDK puede ponerlo y viaja firmado dentro del ID token. El backend (persistence.is_admin_token)
y las reglas de Firestore lo aceptan.

El correo NO va en el repositorio ni en los argumentos: se lee de la variable de entorno ADMIN_EMAIL.
Las credenciales de la cuenta de servicio se toman de --key, de GOOGLE_APPLICATION_CREDENTIALS o de
FIREBASE_SERVICE_ACCOUNT_JSON (el JSON, no la ruta).

    PowerShell:
        $env:ADMIN_EMAIL = "tu-correo@ejemplo.com"
        python scripts/grant_admin_claim.py --key ruta\\a\\cuenta-de-servicio.json                  # superadmin
        python scripts/grant_admin_claim.py --key ruta\\a\\cuenta-de-servicio.json --role finance    # superadmin | finance | support | analyst
        python scripts/grant_admin_claim.py --key ruta\\a\\cuenta-de-servicio.json --revoke

Roles del panel (claim `adminRole`; sin él, `admin: true` equivale a superadmin):
    superadmin  todo, incluida la purga, el reinicio de 2FA y la bitácora
    finance     facturación, Stripe, IA, cortesías (comp), cupones y exportes
    support     clientes, feedback, beta, notas y cierre de sesiones
    analyst     solo lectura, con correos enmascarados

Se conservan los demás claims de la cuenta. Tras concederlo, el administrador debe cerrar sesión y volver a
entrar (o esperar hasta 1 h a que su token se renueve) para que el claim llegue a su ID token.
"""
import argparse
import json
import os
import sys

import firebase_admin
from firebase_admin import auth, credentials

PROJECT_ID = os.environ.get("FIREBASE_PROJECT_ID", "portify-6467f")


def _credential(key_path: str | None):
    if key_path:
        return credentials.Certificate(key_path)
    raw = os.environ.get("FIREBASE_SERVICE_ACCOUNT_JSON", "").strip()
    if raw:
        return credentials.Certificate(json.loads(raw))
    if os.environ.get("GOOGLE_APPLICATION_CREDENTIALS"):
        return credentials.ApplicationDefault()
    sys.exit("Falta la cuenta de servicio: usa --key, GOOGLE_APPLICATION_CREDENTIALS o FIREBASE_SERVICE_ACCOUNT_JSON.")


ROLES = ("superadmin", "finance", "support", "analyst")


def compute_claims(existing: dict | None, role: str = "superadmin", revoke: bool = False) -> dict:
    """Claims resultantes: conserva los ajenos al panel; `admin: true` + `adminRole` al conceder, ambos fuera al retirar."""
    if role not in ROLES:
        raise ValueError(f"Rol no válido: {role!r}. Usa uno de {', '.join(ROLES)}.")
    claims = dict(existing or {})
    if revoke:
        claims.pop("admin", None)
        claims.pop("adminRole", None)
    else:
        claims["admin"] = True
        claims["adminRole"] = role
    return claims


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--key", help="Ruta al JSON de la cuenta de servicio de Firebase.")
    parser.add_argument("--revoke", action="store_true", help="Retira el claim (admin y adminRole) en vez de concederlo.")
    parser.add_argument("--role", choices=ROLES, default="superadmin", help="Rol del panel (por omisión: superadmin).")
    args = parser.parse_args()

    email = os.environ.get("ADMIN_EMAIL", "").strip().lower()
    if not email and sys.stdin.isatty():
        # Sin variable de entorno, lo escribe la persona en su terminal: así el correo no pasa por ningún
        # historial de comandos ni por quien haya lanzado el script.
        email = input("Correo de la cuenta de administrador: ").strip().lower()
    if not email:
        sys.exit("Define la variable de entorno ADMIN_EMAIL o escribe el correo cuando el script lo pida.")

    firebase_admin.initialize_app(_credential(args.key), {"projectId": PROJECT_ID})
    try:
        user = auth.get_user_by_email(email)
    except auth.UserNotFoundError:
        sys.exit("No existe una cuenta de Firebase con ese correo.")

    if not args.revoke and not user.email_verified:
        sys.exit("El correo de esa cuenta no está verificado: verifícalo antes de darle privilegios de administrador.")
    claims = compute_claims(user.custom_claims, args.role, args.revoke)
    auth.set_custom_user_claims(user.uid, claims or None)
    # Sin el correo en la salida: el uid basta para identificar la cuenta en la consola de Firebase.
    print(f"uid {user.uid}: claim admin {'retirado' if args.revoke else 'concedido (rol ' + args.role + ')'}. Claims ahora: {sorted(claims)}")
    print("Cierra sesión y vuelve a entrar para que el claim llegue al ID token.")


if __name__ == "__main__":
    main()

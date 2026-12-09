"""Restaura (o sólo valida) un respaldo cifrado creado por backup_service.py.

Por defecto NUNCA toca PostgreSQL: descifra el .bpbackup, verifica el checksum
y reporta cuántas filas trae cada tabla. Sólo con --apply se escriben los datos,
y se exige --yes para confirmar que se sobreescribirá producción.

Uso:
  python restore_service.py --file backups/blackportfolio-...bpbackup      # sólo valida
  python restore_service.py --latest                                       # baja el más reciente del bucket y valida
  python restore_service.py --file <archivo> --apply --yes                 # restaura a PostgreSQL
"""
import argparse
import json
from datetime import datetime

from pathlib import Path

from sqlalchemy import BigInteger, Integer, inspect, text

from admin_models import AdminAuditLog
from backup_service import (
    _backup_dir, _firebase_bucket, _local_backups,
    decrypt_backup, BACKUP_PREFIX, MODEL_TABLES,
)
from persistence import create_tables, get_session


def _revive_value(value):
    if isinstance(value, dict) and "__datetime__" in value:
        return datetime.fromisoformat(value["__datetime__"])
    return value


def _reset_sequences(session) -> list[str]:
    """PostgreSQL: tras insertar filas con su `id` explícito la secuencia serial se queda atrás y el siguiente INSERT
    normal choca con la llave primaria. Se coloca cada secuencia en MAX(id)+1. SQLite no usa secuencias: no hace nada.
    Los nombres de tabla/columna salen de los modelos (constantes del código), no de datos del respaldo."""
    if session.get_bind().dialect.name != "postgresql":
        return []
    reset: list[str] = []
    for table_name, model in MODEL_TABLES:
        pks = inspect(model).primary_key
        if len(pks) != 1 or not isinstance(pks[0].type, (Integer, BigInteger)):
            continue
        col = pks[0].name
        seq = session.execute(text("SELECT pg_get_serial_sequence(:t, :c)"), {"t": table_name, "c": col}).scalar()
        if not seq:
            continue
        session.execute(
            text(f'SELECT setval(:s, COALESCE((SELECT MAX("{col}") FROM "{table_name}"), 0) + 1, false)'), {"s": seq})
        reset.append(table_name)
    return reset


def load_encrypted(*, file: str | None, latest: bool, remote: str | None) -> bytes:
    if file:
        with open(file, "rb") as handle:
            return handle.read()
    backup_dir = _backup_dir()
    if backup_dir:
        if remote:
            name = remote if remote.endswith(".bpbackup") else remote + ".bpbackup"
            return (Path(backup_dir) / name).read_bytes()
        if latest:
            files = _local_backups(backup_dir)
            if not files:
                raise RuntimeError(f"No hay respaldos en BACKUP_DIR ({backup_dir}).")
            newest = files[-1]
            print(f"Respaldo seleccionado: {newest}")
            return newest.read_bytes()
        raise RuntimeError("Indica --file, --latest o --remote.")
    bucket = _firebase_bucket()
    if remote:
        name = remote if remote.startswith(BACKUP_PREFIX) else BACKUP_PREFIX + remote
        return bucket.blob(name).download_as_bytes()
    if latest:
        blobs = list(bucket.list_blobs(prefix=BACKUP_PREFIX))
        if not blobs:
            raise RuntimeError("No hay respaldos en el bucket.")
        newest = max(blobs, key=lambda blob: blob.time_created)
        print(f"Respaldo seleccionado: {newest.name}")
        return newest.download_as_bytes()
    raise RuntimeError("Indica --file, --latest o --remote.")


def restore(payload: dict) -> dict:
    create_tables()
    scope = get_session()
    session = next(scope)
    applied = {}
    try:
        models = dict(MODEL_TABLES)
        # Orden de inserción: usuarios primero (FK de portfolio_snapshots).
        for table_name, model in MODEL_TABLES:
            rows = payload["tables"].get(table_name, [])
            for row in rows:
                values = {k: _revive_value(v) for k, v in row.items()}
                if model is AdminAuditLog:
                    # La bitácora es INMUTABLE: merge() sobre una fila que ya existe dispara `before_update`, que lanza y
                    # abortaba la restauración entera. Lo que ya está se deja tal cual; solo se añade lo que falta.
                    if session.get(model, values["id"]) is not None:
                        continue
                    session.add(model(**values))
                else:
                    session.merge(model(**values))
            applied[table_name] = len(rows)
        session.flush()
        _reset_sequences(session)
        session.commit()
        return applied
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()
        scope.close()


def main() -> int:
    parser = argparse.ArgumentParser(description="Valida o restaura un respaldo cifrado.")
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--file", help="Ruta local del archivo .bpbackup")
    source.add_argument("--latest", action="store_true", help="Usa el respaldo más reciente del bucket")
    source.add_argument("--remote", help="Nombre del respaldo en el bucket")
    parser.add_argument("--apply", action="store_true", help="Escribe los datos en PostgreSQL (por defecto sólo valida)")
    parser.add_argument("--yes", action="store_true", help="Confirma la sobreescritura de producción")
    args = parser.parse_args()

    encrypted = load_encrypted(file=args.file, latest=args.latest, remote=args.remote)
    payload, checksum = decrypt_backup(encrypted)
    counts = {name: len(rows) for name, rows in payload["tables"].items()}
    print(json.dumps({
        "checksum": checksum,
        "schemaVersion": payload.get("schemaVersion"),
        "createdAt": payload.get("createdAt"),
        "tables": counts,
        "valid": True,
    }, indent=2))

    if not args.apply:
        print("\nValidación correcta. Para restaurar a PostgreSQL: --apply --yes")
        return 0
    if not args.yes:
        print("\n--apply requiere --yes para sobreescribir producción. Cancelado.")
        return 1

    applied = restore(payload)
    print("\nRestauración aplicada:")
    print(json.dumps(applied, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

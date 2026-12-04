"""/api/logo/{symbol}: el CDN de logos (Elbstream) indexa el ticker CON su sufijo de
bolsa (WALMEX.MX sí, WALMEX no) y las criptos sin la divisa (BTC, no BTC-USD).
Se sustituye la sesión HTTP: ninguna prueba sale a internet."""
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

import api

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32


@pytest.fixture
def upstream(monkeypatch):
    """Registra las URLs pedidas; responde PNG solo para los símbolos de `tiene`."""
    estado = SimpleNamespace(llamadas=[], tiene=set())

    def get(url, params=None, timeout=None, **kw):
        estado.llamadas.append(url.rsplit("/", 1)[1])
        estado.kw = kw
        ok = estado.llamadas[-1] in estado.tiene
        return SimpleNamespace(
            status_code=200 if ok else 404,
            content=PNG if ok else b"",
            headers={"content-type": "image/png" if ok else "text/plain"},
        )

    monkeypatch.setattr(api._HTTP_SESSION, "get", get)
    return estado


@pytest.fixture
def client():
    return TestClient(api.app)


def test_ticker_mexicano_conserva_el_sufijo(client, upstream):
    upstream.tiene = {"TLOGO1.MX"}
    r = client.get("/api/logo/tlogo1.mx")
    assert r.status_code == 200 and r.content == PNG
    assert upstream.llamadas == ["TLOGO1.MX"]  # no se recorta a TLOGO1


def test_cripto_de_yahoo_cae_al_simbolo_sin_divisa(client, upstream):
    upstream.tiene = {"TCRIPT"}
    r = client.get("/api/logo/TCRIPT-USD")
    assert r.status_code == 200
    assert upstream.llamadas == ["TCRIPT-USD", "TCRIPT"]


def test_sin_logo_da_404_y_se_cachea(client, upstream):
    assert client.get("/api/logo/TNOHAY.MX").status_code == 404
    assert client.get("/api/logo/TNOHAY.MX").status_code == 404
    assert upstream.llamadas == ["TNOHAY.MX"]  # la segunda salió de la caché


def test_simbolo_invalido_no_llega_al_proveedor(client, upstream):
    for malo in ("-ABC", ".."):
        assert client.get(f"/api/logo/{malo}").status_code == 404
    assert upstream.llamadas == []


def test_404_va_sin_cuerpo_json_y_con_corp(client, upstream):
    """Un JSON a un <img> entre orígenes dispara ERR_BLOCKED_BY_ORB en Chrome."""
    r = client.get("/api/logo/TVACIO.MX")
    assert r.status_code == 404 and r.content == b""
    assert "json" not in r.headers.get("content-type", "")
    assert r.headers["cross-origin-resource-policy"] == "cross-origin"
    malo = client.get("/api/logo/-ABC")
    assert malo.status_code == 404 and malo.content == b""
    assert malo.headers["cross-origin-resource-policy"] == "cross-origin"


def test_200_lleva_corp_para_el_img_entre_origenes(client, upstream):
    upstream.tiene = {"TCORP"}
    r = client.get("/api/logo/TCORP")
    assert r.status_code == 200 and r.headers["cross-origin-resource-policy"] == "cross-origin"


@pytest.mark.parametrize("fallo", ["excepcion", "429", "503"])
def test_fallo_pasajero_del_proveedor_no_se_cachea(client, monkeypatch, fallo):
    """AAPL y MSFT quedaron 24 h sin logo porque un fallo pasajero se cacheó como 'no hay logo'."""
    sym = "TPASAJ" + fallo[:3].upper()
    llamadas = []

    def get(url, params=None, timeout=None, **kw):
        llamadas.append(url)
        if len(llamadas) == 1:
            if fallo == "excepcion":
                raise TimeoutError("sin red")
            return SimpleNamespace(status_code=int(fallo), content=b"", headers={"content-type": "text/plain"})
        return SimpleNamespace(status_code=200, content=PNG, headers={"content-type": "image/png"})

    monkeypatch.setattr(api._HTTP_SESSION, "get", get)
    primero = client.get(f"/api/logo/{sym}")
    assert primero.status_code == 404 and primero.headers["cache-control"] == "no-store"
    assert client.get(f"/api/logo/{sym}").status_code == 200  # reintentó al proveedor en vez de servir el vacío
    assert len(llamadas) == 2


def test_no_sigue_redirecciones_del_proveedor(client, upstream):
    """SSRF: el origen es un prefijo fijo, pero un 302 del proveedor podría apuntar a la red interna."""
    upstream.tiene = {"TREDIR1"}
    assert client.get("/api/logo/tredir1").status_code == 200
    assert upstream.kw.get("allow_redirects") is False


def test_un_302_del_proveedor_no_es_logo_ni_se_cachea(client, monkeypatch):
    llamadas = []

    def get(url, params=None, timeout=None, **kw):
        llamadas.append(kw.get("allow_redirects"))
        return SimpleNamespace(status_code=302, content=b"", headers={"location": "http://169.254.169.254/"})

    monkeypatch.setattr(api._HTTP_SESSION, "get", get)
    r = client.get("/api/logo/TREDIR2")
    assert r.status_code == 404 and r.headers["cache-control"] == "no-store"
    assert llamadas == [False]

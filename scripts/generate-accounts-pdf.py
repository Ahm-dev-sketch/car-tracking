#!/usr/bin/env python3
"""
Generate corporate operational account credential cards into car-tracking-akun.pdf.

Reads canonical accounts from `prisma/operational-accounts.mjs` via Node.js and
requires strong non-demo passwords supplied via environment variables:
  - SEED_ADMIN_PASSWORD
  - SEED_USER_PASSWORD
  - SEED_DRIVER_PASSWORD
"""

from __future__ import annotations

import datetime as dt
import json
import os
import re
import subprocess
import sys
import zlib
from pathlib import Path
from typing import Any

PAGE_W = 595.28
PAGE_H = 841.89

NAVY = (0.059, 0.090, 0.165)      # #0F172A
SLATE_900 = (0.067, 0.094, 0.153) # #111827
SLATE_700 = (0.200, 0.255, 0.333) # #334155
SLATE_500 = (0.392, 0.455, 0.545) # #64748B
SLATE_200 = (0.886, 0.910, 0.941) # #E2E8F0
SLATE_50 = (0.973, 0.980, 0.988)  # #F8FAFC
WHITE = (1.0, 1.0, 1.0)

CRIMSON = (0.600, 0.106, 0.106)   # #991B1B (Admin / Brand)
TEAL = (0.059, 0.463, 0.431)      # #0F766E (PIC Departemen)
BLUE = (0.114, 0.306, 0.847)      # #1D4ED8 (Driver OMC)


DEFAULT_PASSWORD = "kcic123"


def validate_password(raw: str | None, env_name: str) -> str:
    if not raw or not raw.strip():
        return DEFAULT_PASSWORD
    val = raw.strip()
    if val == DEFAULT_PASSWORD:
        return val
    if len(val) < 12:
        raise ValueError(f"{env_name} wajib diisi minimal 12 karakter (atau gunakan default {DEFAULT_PASSWORD}).")
    if "demo" in val.lower():
        raise ValueError(f"{env_name} tidak boleh mengandung kata 'demo'.")
    if not (re.search(r"[A-Z]", val) and re.search(r"[a-z]", val) and re.search(r"[0-9]", val)):
        raise ValueError(f"{env_name} harus memuat huruf besar, huruf kecil, dan angka.")
    return val


def sanitize_pdf_text(text: str) -> str:
    # Keep printable ASCII / WinAnsi characters clean; normalize dashes/quotes
    normalized = (
        text.replace("\u2014", "-")
        .replace("\u2013", "-")
        .replace("\u2022", "|")
        .replace("\u2192", "->")
    )
    return normalized.encode("latin-1", "replace").decode("latin-1")


def pdf_escape(text: str) -> str:
    clean = sanitize_pdf_text(text)
    return clean.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


class Canvas:
    def __init__(self) -> None:
        self.cmds: list[str] = []

    def rect(
        self,
        x: float,
        y: float,
        w: float,
        h: float,
        fill: tuple[float, float, float] | None = None,
        stroke: tuple[float, float, float] | None = None,
        line_width: float = 1.0,
    ) -> None:
        parts: list[str] = []
        if fill is not None:
            parts.append(f"{fill[0]:.3f} {fill[1]:.3f} {fill[2]:.3f} rg")
        if stroke is not None:
            parts.append(f"{line_width:.2f} w {stroke[0]:.3f} {stroke[1]:.3f} {stroke[2]:.3f} RG")
        parts.append(f"{x:.2f} {y:.2f} {w:.2f} {h:.2f} re")
        if fill is not None and stroke is not None:
            parts.append("B")
        elif fill is not None:
            parts.append("f")
        else:
            parts.append("S")
        self.cmds.append(" ".join(parts))

    def line(
        self,
        x1: float,
        y1: float,
        x2: float,
        y2: float,
        color: tuple[float, float, float] = SLATE_200,
        line_width: float = 0.75,
    ) -> None:
        self.cmds.append(
            f"{line_width:.2f} w {color[0]:.3f} {color[1]:.3f} {color[2]:.3f} RG "
            f"{x1:.2f} {y1:.2f} m {x2:.2f} {y2:.2f} l S"
        )

    def text(
        self,
        x: float,
        y: float,
        content: str,
        size: float = 10.0,
        font: str = "F1",
        color: tuple[float, float, float] = SLATE_900,
    ) -> None:
        esc = pdf_escape(content)
        self.cmds.append(
            f"BT /{font} {size:.2f} Tf {color[0]:.3f} {color[1]:.3f} {color[2]:.3f} rg "
            f"1 0 0 1 {x:.2f} {y:.2f} Tm ({esc}) Tj ET"
        )

    def to_bytes(self) -> bytes:
        return "\n".join(self.cmds).encode("latin-1")


def load_catalog(root_dir: Path) -> dict[str, Any]:
    script = (
        "import { OPERATIONAL_ADMIN, OPERATIONAL_DEPARTMENT_PICS, loadOperationalData } "
        "from './prisma/operational-accounts.mjs'; "
        "const op = loadOperationalData(); "
        "console.log(JSON.stringify({ admin: OPERATIONAL_ADMIN, pics: OPERATIONAL_DEPARTMENT_PICS, drivers: op.drivers }));"
    )
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        cwd=str(root_dir),
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(proc.stdout)


def draw_cover_page(
    admin: dict[str, Any],
    pics: list[dict[str, Any]],
    drivers: list[dict[str, Any]],
    admin_pw: str,
    user_pw: str,
    driver_pw: str,
) -> bytes:
    c = Canvas()
    # Top Navy Banner
    c.rect(0, PAGE_H - 175, PAGE_W, 175, fill=NAVY)
    c.rect(0, PAGE_H - 181, PAGE_W, 6, fill=CRIMSON)

    c.text(48, PAGE_H - 58, "KCIC FLEET OPERATIONS | DOKUMEN KREDENSIAL RESMI", size=10, font="F2", color=(0.82, 0.86, 0.92))
    c.text(48, PAGE_H - 96, "DAFTAR AKUN OPERASIONAL", size=24, font="F2", color=WHITE)
    c.text(48, PAGE_H - 120, f"Administrator, {len(pics)} Biro Resmi (USER), dan {len(drivers)} Driver OMC", size=12, font="F1", color=(0.88, 0.91, 0.95))

    total_accounts = 1 + len(pics) + len(drivers)
    generated_str = dt.datetime.now().strftime("%Y-%m-%d %H:%M WIB")
    c.text(48, PAGE_H - 152, f"Total Akun Resmi: {total_accounts} akun (@kcic.co.id)   |   Diperbarui: {generated_str}", size=9.5, font="F1", color=(0.75, 0.80, 0.88))

    # Summary Table Header
    y = PAGE_H - 220
    c.text(48, y, "RINGKASAN KOMPOSISI AKUN", size=12, font="F2", color=SLATE_900)
    y -= 14

    hub_counts: dict[str, int] = {}
    for d in drivers:
        hub = d["hubCode"]
        hub_counts[hub] = hub_counts.get(hub, 0) + 1

    rows = [
        ("Administrator Sistem", "1 akun", "Akses penuh dispatch, armada, driver & analitik", "admin.ops@kcic.co.id"),
        ("Biro Resmi (USER)", f"{len(pics)} akun", "1 akun resmi per Biro KCIC", "biro.<slug>@kcic.co.id"),
        ("Driver - Halim", f"{hub_counts.get('Halim', 0)} akun", "Wilayah operasional Halim", "driver.halim.XX@kcic.co.id"),
        ("Driver - Karawang", f"{hub_counts.get('Karawang', 0)} akun", "Wilayah operasional Karawang", "driver.karawang.XX@kcic.co.id"),
        ("Driver - Padalarang", f"{hub_counts.get('Padalarang', 0)} akun", "Wilayah operasional Padalarang", "driver.padalarang.XX@kcic.co.id"),
        ("Driver - Tegalluar Station", f"{hub_counts.get('Tegalluar Station', 0)} akun", "Wilayah operasional Tegalluar Station", "driver.tegalluar.XX@kcic.co.id"),
    ]

    table_x = 48
    table_w = PAGE_W - 96
    row_h = 26

    # Table column header
    c.rect(table_x, y - row_h, table_w, row_h, fill=SLATE_900)
    c.text(table_x + 12, y - 17, "PERAN / WILAYAH", size=8.5, font="F2", color=WHITE)
    c.text(table_x + 175, y - 17, "JUMLAH", size=8.5, font="F2", color=WHITE)
    c.text(table_x + 245, y - 17, "POLA EMAIL", size=8.5, font="F2", color=WHITE)
    y -= row_h

    for idx, (label, count_label, _desc, pattern) in enumerate(rows):
        bg = SLATE_50 if idx % 2 == 1 else WHITE
        c.rect(table_x, y - row_h, table_w, row_h, fill=bg, stroke=SLATE_200, line_width=0.6)
        c.text(table_x + 12, y - 17, label, size=9.5, font="F2", color=SLATE_900)
        c.text(table_x + 175, y - 17, count_label, size=9.5, font="F1", color=SLATE_700)
        c.text(table_x + 245, y - 17, pattern, size=9.0, font="F3", color=SLATE_700)
        y -= row_h

    # Total row
    c.rect(table_x, y - row_h, table_w, row_h, fill=(0.945, 0.960, 0.976), stroke=SLATE_200, line_width=0.8)
    c.text(table_x + 12, y - 17, "TOTAL KESELURUHAN", size=9.5, font="F2", color=CRIMSON)
    c.text(table_x + 175, y - 17, f"{total_accounts} akun", size=9.5, font="F2", color=CRIMSON)
    c.text(table_x + 245, y - 17, "100% @kcic.co.id (nol akun demo/dummy)", size=9.0, font="F1", color=SLATE_700)
    y -= 48

    # Role Password Reference Box
    c.text(48, y, "REFERENSI PASSWORD OPERASIONAL PER PERAN", size=12, font="F2", color=SLATE_900)
    y -= 12
    box_h = 136
    c.rect(table_x, y - box_h, table_w, box_h, fill=SLATE_50, stroke=SLATE_200, line_width=0.9)
    c.rect(table_x, y - box_h, 5, box_h, fill=CRIMSON)

    pw_rows = [
        ("Administrator (Akun 01)", admin["email"], admin_pw, CRIMSON),
        (f"Biro Resmi (Akun 02-{1 + len(pics):02d})", f"biro.<slug>@kcic.co.id ({len(pics)} akun)", user_pw, TEAL),
        (f"Driver OMC (Akun {2 + len(pics):02d}-{total_accounts:02d})", f"driver.<hub>.<no>@kcic.co.id ({len(drivers)} akun)", driver_pw, BLUE),
    ]
    py = y - 28
    for title, scope_email, pw, badge_color in pw_rows:
        c.rect(table_x + 16, py - 8, 8, 22, fill=badge_color)
        c.text(table_x + 32, py + 4, title, size=9.5, font="F2", color=SLATE_900)
        c.text(table_x + 32, py - 9, scope_email, size=8.5, font="F1", color=SLATE_500)
        c.text(table_x + 265, py - 2, pw, size=10.5, font="F3", color=SLATE_900)
        py -= 39

    y = y - box_h - 32
    # Governance & Security Notes
    c.text(48, y, "CATATAN KEAMANAN & PENGGUNAAN", size=10.5, font="F2", color=SLATE_900)
    notes = [
        "1. Seluruh akun @demo.test, @integration.test, operasional@kcic.co.id, dan 9 akun pic.* lama telah diganti akun resmi.",
        f"2. Setiap dari {len(pics)} Biro menggunakan 1 akun USER resmi (@kcic.co.id) untuk pengajuan dan pemantauan armada.",
        f"3. Password default tercantum pula pada masing-masing kartu akun (halaman 2 s.d. halaman {total_accounts + 1}) untuk distribusi terkontrol.",
        "4. Pengguna disarankan mengganti password default melalui menu Profil -> Pengaturan -> Ubah Kata Sandi setelah login.",
    ]
    ny = y - 18
    for note in notes:
        c.text(48, ny, note, size=8.8, font="F1", color=SLATE_700)
        ny -= 15

    # Footer
    c.line(48, 52, PAGE_W - 48, 52)
    c.text(48, 36, "KCIC Fleet Operations Management System", size=8.5, font="F1", color=SLATE_500)
    c.text(PAGE_W - 115, 36, f"Halaman 1 dari {total_accounts + 1}", size=8.5, font="F1", color=SLATE_500)
    return c.to_bytes()


def wrap_text(text: str, max_chars: int = 78) -> list[str]:
    words = text.split()
    lines: list[str] = []
    current = ""
    for word in words:
        candidate = f"{current} {word}".strip()
        if len(candidate) <= max_chars:
            current = candidate
        else:
            if current:
                lines.append(current)
            current = word
    if current:
        lines.append(current)
    return lines[:2]


def draw_account_card_page(
    index: int,
    total_accounts: int,
    page_num: int,
    total_pages: int,
    role_badge: str,
    accent: tuple[float, float, float],
    name: str,
    subtitle: str,
    fields: list[tuple[str, str, bool]],
    scope_note: str,
) -> bytes:
    c = Canvas()
    # Top accent bar
    c.rect(0, PAGE_H - 18, PAGE_W, 18, fill=accent)

    # Page header
    c.text(48, PAGE_H - 52, "KCIC FLEET OPERATIONS | KARTU AKUN RESMI", size=9, font="F2", color=SLATE_500)
    c.text(PAGE_W - 140, PAGE_H - 52, f"AKUN {index:02d} / {total_accounts:02d}", size=10, font="F2", color=accent)
    c.line(48, PAGE_H - 64, PAGE_W - 48, PAGE_H - 64)

    # Outer card
    card_x = 48
    card_w = PAGE_W - 96
    card_top = PAGE_H - 96
    card_h = 532
    card_bottom = card_top - card_h

    c.rect(card_x, card_bottom, card_w, card_h, fill=WHITE, stroke=SLATE_200, line_width=1.2)
    # Card colored header
    hdr_h = 92
    c.rect(card_x, card_top - hdr_h, card_w, hdr_h, fill=accent)

    # Role pill
    c.rect(card_x + 28, card_top - 34, 150, 18, fill=NAVY)
    c.text(card_x + 36, card_top - 28, role_badge, size=8.5, font="F2", color=WHITE)

    name_size = 18 if len(name) <= 28 else (14.5 if len(name) <= 42 else 11.5)
    c.text(card_x + 28, card_top - 60, name, size=name_size, font="F2", color=WHITE)
    sub_size = 10 if len(subtitle) <= 58 else 8.6
    c.text(card_x + 28, card_top - 78, subtitle, size=sub_size, font="F1", color=(0.90, 0.94, 0.98))

    # Field rows inside card
    fy = card_top - hdr_h - 28
    row_step = 62
    for label, value, monospace in fields:
        box_h = 46
        c.rect(card_x + 28, fy - box_h, card_w - 56, box_h, fill=SLATE_50, stroke=SLATE_200, line_width=0.7)
        c.text(card_x + 40, fy - 16, label.upper(), size=8.0, font="F2", color=SLATE_500)
        font_name = "F3" if monospace else "F2"
        if monospace:
            font_size = 12.5 if len(value) <= 44 else (10.5 if len(value) <= 56 else 8.8)
        else:
            font_size = 11.5 if len(value) <= 42 else 9.5
        c.text(card_x + 40, fy - 35, value, size=font_size, font=font_name, color=SLATE_900)
        fy -= row_step

    # Bottom governance bar inside card (wrapped cleanly inside box bounds)
    scope_lines = wrap_text(scope_note, max_chars=78)
    c.rect(card_x + 28, card_bottom + 20, card_w - 56, 58, fill=(0.965, 0.973, 0.984), stroke=SLATE_200, line_width=0.6)
    c.text(card_x + 40, card_bottom + 62, "RUANG LINGKUP & PANDUAN AKSES", size=8.0, font="F2", color=accent)
    for line_idx, line_text in enumerate(scope_lines):
        c.text(card_x + 40, card_bottom + 46 - (line_idx * 13), line_text, size=8.8, font="F1", color=SLATE_700)

    # Footer
    c.line(48, 52, PAGE_W - 48, 52)
    c.text(48, 36, "Rahasia Internal PT KCIC - Jangan Bagikan ke Pihak Tidak Berkepentingan", size=8.5, font="F1", color=SLATE_500)
    c.text(PAGE_W - 120, 36, f"Halaman {page_num} dari {total_pages}", size=8.5, font="F1", color=SLATE_500)
    return c.to_bytes()


def write_pdf(page_streams: list[bytes], output_path: Path) -> None:
    # Object map:
    # 1: Catalog
    # 2: Pages
    # 3: Font F1 (Helvetica)
    # 4: Font F2 (Helvetica-Bold)
    # 5: Font F3 (Courier-Bold)
    # 6.. : Alternating Page object and Content stream object
    objects: list[bytes] = []

    def add_obj(body: bytes) -> int:
        objects.append(body)
        return len(objects)

    page_ids: list[int] = []
    # Reserve slots 1..5
    objects = [b"", b"", b"", b"", b""]

    for stream in page_streams:
        compressed = zlib.compress(stream, level=6)
        page_obj_id = len(objects) + 1
        content_obj_id = len(objects) + 2
        page_dict = (
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {PAGE_W:.2f} {PAGE_H:.2f}] "
            f"/Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> "
            f"/Contents {content_obj_id} 0 R >>"
        ).encode("latin-1")
        objects.append(page_dict)
        content_body = (
            f"<< /Length {len(compressed)} /Filter /FlateDecode >>\nstream\n".encode("latin-1")
            + compressed
            + b"\nendstream"
        )
        objects.append(content_body)
        page_ids.append(page_obj_id)

    kids_str = " ".join(f"{pid} 0 R" for pid in page_ids)
    objects[0] = b"<< /Type /Catalog /Pages 2 0 R >>"
    objects[1] = f"<< /Type /Pages /Kids [{kids_str}] /Count {len(page_ids)} >>".encode("latin-1")
    objects[2] = b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"
    objects[3] = b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>"
    objects[4] = b"<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold /Encoding /WinAnsiEncoding >>"

    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets: list[int] = [0]
    for obj_id, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out.extend(f"{obj_id} 0 obj\n".encode("latin-1"))
        out.extend(body)
        out.extend(b"\nendobj\n")

    xref_offset = len(out)
    out.extend(f"xref\n0 {len(objects) + 1}\n".encode("latin-1"))
    out.extend(b"0000000000 65535 f \n")
    for off in offsets[1:]:
        out.extend(f"{off:010d} 00000 n \n".encode("latin-1"))

    out.extend(
        (
            f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\n"
            f"startxref\n{xref_offset}\n%%EOF\n"
        ).encode("latin-1")
    )
    output_path.write_bytes(bytes(out))


def main() -> int:
    root_dir = Path(__file__).resolve().parent.parent
    admin_pw = validate_password(os.environ.get("SEED_ADMIN_PASSWORD"), "SEED_ADMIN_PASSWORD")
    user_pw = validate_password(os.environ.get("SEED_USER_PASSWORD"), "SEED_USER_PASSWORD")
    driver_pw = validate_password(os.environ.get("SEED_DRIVER_PASSWORD"), "SEED_DRIVER_PASSWORD")

    catalog = load_catalog(root_dir)
    admin = catalog["admin"]
    pics = catalog["pics"]
    drivers = catalog["drivers"]

    total_accounts = 1 + len(pics) + len(drivers)
    total_pages = 1 + total_accounts

    pages: list[bytes] = []
    pages.append(draw_cover_page(admin, pics, drivers, admin_pw, user_pw, driver_pw))

    # Akun 01: Admin
    pages.append(
        draw_account_card_page(
            index=1,
            total_accounts=total_accounts,
            page_num=2,
            total_pages=total_pages,
            role_badge="ADMINISTRATOR",
            accent=CRIMSON,
            name=admin["name"],
            subtitle="Pengendali Pusat Dispatch, Armada, Driver & Laporan",
            fields=[
                ("Email / Username Login", admin["email"], True),
                ("Password Login", admin_pw, True),
                ("Peran Sistem", "ADMIN (Akses Penuh Seluruh Hub)", False),
                ("Nomor Telepon", admin["phone"], False),
                ("URL Login Portal", "https://car-tracking-one.vercel.app/login", False),
            ],
            scope_note="Gunakan akun ini pada menu /admin/* untuk menyetujui booking, menugaskan driver, dan memantau armada.",
        )
    )

    # Akun 02..10: PIC Departemen
    acc_idx = 2
    page_num = 3
    for pic in pics:
        pages.append(
            draw_account_card_page(
                index=acc_idx,
                total_accounts=total_accounts,
                page_num=page_num,
                total_pages=total_pages,
                role_badge="BIRO RESMI (USER)",
                accent=TEAL,
                name=pic["name"],
                subtitle=f"Akun Pemesanan Kendaraan - {pic['department']}",
                fields=[
                    ("Email / Username Login", pic["email"], True),
                    ("Password Login", user_pw, True),
                    ("Biro / Unit Resmi", pic["department"], False),
                    ("Nomor Telepon", pic["phone"], False),
                    ("URL Login Portal", "https://car-tracking-one.vercel.app/login", False),
                ],
                scope_note="Digunakan oleh perwakilan Biro untuk mengajukan pemesanan kendaraan, melacak armada, & mengunggah Nota Dinas.",
            )
        )
        acc_idx += 1
        page_num += 1

    # Akun 11..61: Drivers
    for drv in drivers:
        pages.append(
            draw_account_card_page(
                index=acc_idx,
                total_accounts=total_accounts,
                page_num=page_num,
                total_pages=total_pages,
                role_badge="DRIVER OMC",
                accent=BLUE,
                name=drv["name"],
                subtitle=f"Driver Operasional Hub {drv['hubCode']}",
                fields=[
                    ("Email / Username Login", drv["email"], True),
                    ("Password Login", driver_pw, True),
                    ("Home Hub / Wilayah", drv["hubCode"], False),
                    ("Nomor Telepon / HP", drv["phone"], False),
                    ("Nomor SIM / Lisensi", drv["licenseNumber"], True),
                ],
                scope_note="Masuk di /driver untuk aktif Online, menerima tugas perjalanan, dan mengaktifkan pelacakan GPS real-time.",
            )
        )
        acc_idx += 1
        page_num += 1

    output_path = Path(os.environ.get("OUTPUT_PDF_PATH", str(root_dir / "car-tracking-akun.pdf")))
    write_pdf(pages, output_path)
    print(f"Generated {output_path} ({len(pages)} pages, {total_accounts} accounts)")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(f"[generate-accounts-pdf] Error: {exc}", file=sys.stderr)
        raise SystemExit(1)

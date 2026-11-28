# Panduan Penggunaan Linmas

Linmas adalah toolkit review keamanan defensif Codex-first untuk software yang dibantu AI. Linmas menyediakan CLI, sebelas skill keamanan bernamespace, evaluasi policy deterministik, bukti Proof Chain portabel, dan native MCP server untuk Codex. Skill Linmas juga dapat digunakan oleh AI coding agent lain sesuai tingkat kompatibilitas yang dijelaskan di bawah. Human review tetap wajib untuk setiap hasil.

## Persyaratan

- Node.js 24 atau lebih baru untuk CLI, source checkout, dan runtime MCP lokal.
- Git untuk instalasi dari source dan marketplace Codex.
- Codex CLI atau Codex desktop/app-server untuk jalur plugin Codex.
- Claude Code hanya jika menggunakan jalur managed skill Claude yang sudah diverifikasi.

Linmas tidak meminta API key OpenAI untuk penggunaan Codex berbasis subscription. Autentikasi provider tetap dikelola Codex. Live review bersifat opt-in dan memerlukan konfirmasi eksplisit sebelum input keluar dari komputer.

Installer managed native melakukan mutasi install/uninstall hanya pada platform yang menyediakan primitive filesystem aman yang diperlukan. Di Windows, apply scoped managed install maupun uninstall berhenti dengan `SAFE_FILESYSTEM_OPERATION_UNAVAILABLE` sebelum mengubah file atau manifest; preview, dry-run, doctor, dan command read-only tetap dapat digunakan. Ini tidak mengklaim dukungan Windows untuk alur install lama tanpa scope.

## Pilih jalur instalasi

| Jalur | Cocok untuk | Yang dipasang |
| --- | --- | --- |
| Source GitHub | Kontributor, development lokal reproducible, dan demo offline | Repository beserta script development |
| npm | Menjalankan CLI Linmas tanpa clone repository | Package dan CLI `linmas` yang dipublish |
| Codex marketplace | Menggunakan skill dan MCP tool Linmas di Codex | Plugin siap pakai `linmas@linmas` |
| Managed skill Claude Code | Menggunakan sebelas skill Linmas di Claude Code | Skill yang dipasang melalui CLI Linmas |

Package npm dan marketplace Codex adalah dua jalur distribusi terpisah. Instalasi package npm tidak otomatis mendaftarkan marketplace Codex, dan instalasi plugin Codex tidak otomatis menambahkan package ke project Node.js lain.

## Kompatibilitas AI agent

[Kebijakan bukti kompatibilitas](docs/compatibility/COMPATIBILITY.md) menetapkan batas klaim per operasi. [Identitas konten clean](compatibility/evidence/v0.9.0-content-identity.json) akan diregenerasi untuk konten final; file itu sendiri belum merupakan clean acceptance. Acceptance record eksternal, yang belum dibuat, harus mengikat SHA commit final, status Git clean, artefak package dan plugin yang diukur, serta evidence disposition. Deteksi instalasi bukan bukti conformance runtime. Branch ini merupakan kandidat 0.9.0 yang belum dirilis; contoh instalasi yang dipin ke 0.8.0 tetap merujuk rilis sebelumnya.

Codex adalah integrasi native utama dan jalur referensi untuk OpenAI Build Week 2026. Linmas tetap compatible dengan agent lain melalui managed installation yang diverifikasi atau instruksi Markdown portabel:

| AI agent atau surface | Tingkat kompatibilitas | Surface Linmas yang tersedia |
| --- | --- | --- |
| Codex | **Utama / native** | Plugin Git marketplace, sebelas skill, tujuh native MCP tool, managed skill directory, dan review melalui provider Codex. |
| Claude Code | **Adapter instalasi terkelola** | Installer mengelola sebelas skill. Registrasi MCP opsional tersedia dari source checkout dan pada rilis berikutnya. Provider Claude API adalah integrasi terpisah. Dukungan form elicitation di Claude Code masih belum diverifikasi. |
| Gemini CLI dan AI coding agent lain | **Portabel / manual** | Import atau adaptasi instruksi `skills/linmas-*/SKILL.md` jika agent mendukung project instruction atau user instruction yang setara. Belum ada installer, provider adapter, registrasi MCP, atau klaim parity khusus Gemini. |

Kompatibilitas portabel mencakup isi instruksi defensif, bukan instalasi otomatis atau perilaku runtime yang identik. Human review, otorisasi, dan safety boundary Linmas tetap berlaku pada setiap host.

## Instalasi dari GitHub

Clone repository publik lalu jalankan demo offline deterministik:

```bash
git clone https://github.com/TanKimGwan/linmas.git
cd linmas
npm ci
npm run demo:judge
```

Demo tersebut adalah replay fixture offline. Tidak melakukan model call dan tidak membutuhkan credential provider.

Agar CLI tersedia sebagai perintah `linmas` di komputer lokal:

```bash
npm link
linmas list
```

Jika tidak ingin membuat global link, jalankan entry point secara langsung:

```bash
node bin/linmas.mjs list
node bin/linmas.mjs review --skill linmas-secure-code-reviewer --input patch.diff
```

## Instalasi dari npm

Untuk instalasi CLI global:

```bash
npm install --global linmas@0.8.0
linmas list
```

Untuk menjalankan sekali tanpa instalasi global:

```bash
npx --yes linmas@0.8.0 list
npx --yes linmas@0.8.0 review --skill linmas-secure-code-reviewer --input patch.diff
```

Untuk dependency lokal project:

```bash
npm install --save-dev linmas@0.8.0
npx linmas list
```

Package npm berisi runtime canonical, skill, policy, contoh, dan source MCP. Package ini sengaja tidak mendaftarkan marketplace ke konfigurasi Codex. Untuk itu gunakan instalasi Codex marketplace di bawah.

## Instalasi sebagai plugin Codex

Tambahkan Git marketplace publik sekali, lalu pasang plugin:

```bash
codex plugin marketplace add TanKimGwan/linmas --ref main
codex plugin add linmas@linmas
codex plugin list
```

### Penting: marketplace berlaku per perangkat

Ini adalah **marketplace repository GitHub publik**, bukan entri pada katalog global Plugins Directory Codex/ChatGPT. Konfigurasi marketplace disimpan secara lokal di setiap komputer. Karena itu, Linmas yang sudah terpasang di satu komputer tidak otomatis muncul pada komputer lain atau pada pencarian katalog global.

Pada setiap komputer yang akan menggunakan Linmas, jalankan:

```bash
codex plugin marketplace add TanKimGwan/linmas --ref v0.8.0
codex plugin add linmas@linmas
codex plugin list
```

Setelah itu, tutup Codex sepenuhnya, buka kembali, lalu buat task baru. Jika plugin belum muncul, pastikan komputer tersebut memiliki Git, Node.js 24+, dan akses jaringan ke GitHub. Publikasi ke Plugins Directory resmi adalah proses terpisah yang memerlukan submission, review, dan approval OpenAI. Publikasi di GitHub dan npm tidak otomatis membuat Linmas muncul di katalog global tersebut.

Untuk release immutable yang reproducible, gunakan ref `v0.8.0`:

```bash
codex plugin marketplace add TanKimGwan/linmas --ref v0.8.0
codex plugin add linmas@linmas
```

Setelah instalasi atau upgrade, restart Codex desktop/app-server dan buat task baru. App-server lama dapat mempertahankan child process MCP dari cache plugin sebelumnya.

Plugin menyediakan sebelas skill:

- `linmas-security-domain-router`
- `linmas-secure-code-reviewer`
- `linmas-cloud-hardening-architect`
- `linmas-controls-compliance-reviewer`
- `linmas-detection-rules-engineer`
- `linmas-exploit-validation-specialist`
- `linmas-incident-triage-lead`
- `linmas-secure-systems-architect`
- `linmas-security-operations-lead`
- `linmas-smart-contract-reviewer`
- `linmas-threat-research-analyst`

Native MCP server menyediakan tepat tujuh tool:

| Tool | Perilaku |
| --- | --- |
| `linmas_review_decide` | Pilihan tindak lanjut reviewer manusia melalui form interaktif atau fallback teks setelah finding tersedia; tidak pernah menjadi approval. |
| `linmas_review_prepare` | Persiapan offline; tidak memanggil provider dan tidak menulis file. |
| `linmas_review_compare` | Perbandingan offline dua capsule tervalidasi. |
| `linmas_policy_evaluate` | Evaluasi policy lokal deterministik. |
| `linmas_proof_verify` | Verifikasi proof bundle offline. |
| `linmas_proof_create` | Write lokal hanya dengan `confirm_write=true`. |
| `linmas_review_execute` | Transmisi ke provider hanya dengan `confirm_transmission=true`; mengembalikan reference terikat yang diperlukan `linmas_review_decide`. |

Setelah `linmas_review_execute` mengembalikan hasil, teruskan `reviewReference.handle` sebagai `review_handle` dan `reviewReference.capsuleDigest` sebagai `capsule_digest` ke `linmas_review_decide`. Jangan mengirim `review_result` dari caller; flow keputusan menggunakan reference process-local dan digest yang harus sama persis.

Dari source checkout ini, `linmas_proof_create` menerima file capsule atau direktori sealed scan Codex Security sebagai `source_path`. Setelah penulisan bundle dimulai, pemanggilan dapat melewati `timeout_ms`. Lihat [kontrak error MCP](mcp/ERRORS.md) untuk batas dan kode error-nya.

Untuk me-refresh instalasi marketplace yang mengikuti ref bergerak seperti
`main`, jalankan:

```bash
codex plugin marketplace upgrade linmas
codex plugin add linmas@linmas
codex plugin marketplace list --json
codex plugin list --json
```

`marketplace upgrade` hanya me-refresh ref yang sudah dikonfigurasi; perintah
itu tidak mengubah ref immutable `v0.7.0`, dan `marketplace add` kedua dengan
`--ref v0.8.0` akan ditolak selama source lama masih terdaftar. Untuk migrasi
marketplace yang dipin ke `v0.7.0`, hapus plugin terpasang dan marketplace lama,
tambahkan ulang dengan `--ref v0.8.0`, pasang plugin lagi, lalu verifikasi ref
dan versi terpasang sesuai [migrasi release 0.8.0](releases/0.8.0.md#upgrade-070--080).
Selalu restart Codex dan buat task baru setelah verifikasi.

Untuk menghapusnya:

```bash
codex plugin remove linmas@linmas
codex plugin marketplace remove linmas
```

Ini adalah instalasi plugin marketplace Codex. Linmas tidak otomatis muncul di katalog plugin ChatGPT `@...`. Plugin/app ChatGPT adalah surface terpisah dan memerlukan ChatGPT App atau remote MCP yang di-host secara terpisah.

## Instalasi managed skill dengan Linmas

Paket npm 0.9.3 hanya memasang skill. Jalankan `npx --yes linmas@0.9.3 install` untuk membuka wizard interaktif. Untuk memilih scope project dan metode secara eksplisit:

```bash
npx --yes linmas@0.9.3 install --skill linmas-secure-code-reviewer --agent claude --scope project --project "$PWD" --method symlink --yes
```

Dari source checkout ini, installer native mengelola skill untuk Claude Code dan Codex pada scope project atau home pengguna. `--project` harus menunjuk direktori yang sudah ada. Scope project menulis di direktori itu; scope global menulis di home dan berbeda dari pemasangan executable npm global.

Lihat preview instalasi project dengan symlink, lalu konfirmasi:

```bash
node bin/linmas.mjs install --skill linmas-secure-code-reviewer --agent claude --scope project --project /path/to/project --method symlink --dry-run
node bin/linmas.mjs install --skill linmas-secure-code-reviewer --agent claude --scope project --project /path/to/project --method symlink --yes
```

Gunakan `--agent codex` atau ulangi `--agent` untuk memilih kedua host. `--all` memilih semua skill Linmas, bukan semua host. `--method copy` membuat file terpisah; `--method symlink` menyimpan satu payload permanen di `.agents/skills` dan memasang symlink relatif untuk Claude. Karena `.agents` adalah folder discovery bersama, harness kompatibel lain dapat melihat payload tersebut.

Periksa ownership dan hapus hanya skill serta host yang dipilih:

```bash
node bin/linmas.mjs doctor --scope project --project /path/to/project
node bin/linmas.mjs uninstall --skill linmas-secure-code-reviewer --agent claude --scope project --project /path/to/project --dry-run
node bin/linmas.mjs uninstall --skill linmas-secure-code-reviewer --agent claude --scope project --project /path/to/project --yes
```

Edit lokal dan file tanpa catatan ownership Linmas yang valid akan dipertahankan. `--yes` mengonfirmasi preview, termasuk registrasi MCP. Penggantian file yang diubah atau unmanaged memerlukan konfirmasi backup interaktif. Gunakan `--no-mcp` untuk memasang skill saja atau `--dry-run` untuk melihat preview. Jika percobaan registrasi gagal, skill yang sudah dipasang tetap tersedia. Kode keluar bergantung pada jenis kegagalan yang dijelaskan di bawah. Jika entri MCP `linmas` sudah ada di luar pengelolaan Linmas, perintah install mempertahankan entri, melaporkan konflik, dan keluar dengan kode nonnol saat setup MCP dikonfirmasi. Gunakan `--no-mcp` untuk memasang skill tanpa memeriksa entri tersebut. Pasang plugin MCP Codex melalui marketplace.

Dari source checkout ini dan pada rilis berikutnya, installer menawarkan registrasi server stdio `linmas` melalui CLI Claude Code. Scope global Linmas memakai scope `user` Claude. Scope `project` menambahkan entri ke `.mcp.json` di proyek dan Claude Code mungkin meminta persetujuan. Installer menyalin runtime ke direktori privat di bawah `.agents` dan mendaftarkan path absolut ke `.agents/linmas-mcp/mcp/server.mjs`. Claude Code menjalankan server dengan `node` dari PATH-nya.

Pada setup pertama dengan konfigurasi yang tidak ambigu, install mempertahankan skill tanpa menyisakan runtime atau catatan MCP dan keluar dengan kode 0 jika `claude` tidak ada di PATH atau spawn gagal dengan `ENOENT`, `ENOEXEC`, atau `EACCES`. Hasil yang sama berlaku jika `add-json` keluar dengan kode 126 atau 127 tanpa mendaftarkan entri, lalu probe `claude --version` juga gagal dijalankan atau keluar dengan kode 126 atau 127. Jalankan ulang `linmas install` setelah Claude Code berfungsi. Jika percobaan registrasi gagal saat catatan MCP dan runtime yang utuh sudah ada, install mempertahankan keduanya dan keluar dengan kode 0 hanya jika `claude` tidak ditemukan di PATH atau spawn gagal dengan `ENOENT`. Kegagalan registrasi lainnya keluar dengan kode bukan nol dan mempertahankan runtime serta catatan. Install tetap memeriksa runtime yang tercatat saat `claude` tidak ditemukan dan mencetak langkah pemulihan jika runtime berubah, diganti, atau hilang. Jika install memastikan runtime dan entri pada scope yang dipilih sama-sama sudah hilang, catatan usang dihapus tanpa langkah pemulihan. Untuk scope global, konfigurasi user harus dapat dipastikan.

Linmas mencari kandidat konfigurasi user Claude lain (`.config.json` atau `.claude*.json` lain) di `$CLAUDE_CONFIG_DIR` (atau `$HOME` jika variabel itu tidak disetel), `$HOME`, dan `$HOME/.claude`. Adanya kandidat atau direktori yang tidak bisa dibaca memblokir setup dan cleanup MCP global. Linmas menampilkan path terkait dan mempertahankan data MCP yang sudah ada. Doctor melaporkan konfigurasi sebagai belum terverifikasi dan keluar dengan kode 0. Hapus atau gabungkan konfigurasi yang tidak terpakai, atau gunakan `--scope project` atau `--no-mcp` saat install.

Entri yang Anda daftarkan sendiri tidak memiliki install ID Linmas dan tetap menjadi milik Anda. Linmas membersihkan registrasi dan runtime-nya saat managed skill Claude terakhir di scope tersebut dihapus. Claude Code menghapus entri MCP berdasarkan nama, jadi pastikan tidak ada proses lain yang mengubah konfigurasi Claude selama uninstall. Gunakan `linmas doctor --scope project|global` untuk memeriksa entri dan runtime. Perintah install yang sama memperbarui runtime terkelola yang tidak diubah pengguna. Linmas mempertahankan runtime yang diubah atau diganti dan mencetak langkah pemulihan. Restart sesi Claude Code setelah refresh.

Registrasi dan runtime bergantung pada mesin serta path checkout. Tambahkan `.agents/linmas-mcp` dan `.agents/.linmas-mcp-*` ke `.gitignore` proyek. Jangan commit entri `linmas` di `.mcp.json`. Uninstall sebelum memindahkan proyek dan pasang ulang di setiap checkout. Setelah uninstall, Claude Code dapat menyisakan objek `mcpServers` kosong di `.mcp.json`.

Untuk uninstall, gunakan checkout dan direktori konfigurasi Claude yang sama. Setelah entri dihapus manual, cleanup bisa selesai tanpa CLI Claude jika Linmas bisa memastikan entri sudah hilang. Jika kandidat konfigurasi memblokir cleanup, periksa path runtime dan install ID yang tercatat, hapus entri jika milik instalasi ini, lalu cadangkan dan hapus atau gabungkan konfigurasi yang tidak terpakai. Ulangi uninstall dengan scope yang sama atau gunakan perintah scoped yang dicetak setelah uninstall legacy.

Uninstall keluar dengan kode nonnol serta mempertahankan runtime dan catatan jika `args` pada entri lain memuat path server yang sama persis dengan yang tercatat. Linmas memeriksa entri lain di tingkat atas pada `.mcp.json` proyek atau `.claude.json` global. Pada file global, Linmas juga memeriksa entri di bawah `projects.*.mcpServers`. Hapus entri yang disebutkan atau arahkan ke path lain, lalu ulangi uninstall. Periksa profil Claude di direktori lain dan `.mcp.json` milik proyek lain sebelum uninstall. Referensi di luar cakupan ini bisa tertinggal setelah runtime dihapus.

Jika registrasi global masih menunggu verifikasi dan entri `linmas` absen dari file utama, uninstall keluar dengan kode nonnol serta mempertahankan runtime dan catatan. Temukan file yang benar-benar digunakan Claude Code dan hapus entri `linmas` jika milik Anda. Pastikan Claude Code menggunakan file utama, lalu ulangi `linmas install` global yang sama untuk mengevaluasi ulang catatan, atau hapus secara manual runtime di path yang dicetak Linmas.

Jika perlu menghapus entri yang sudah dipastikan milik instalasi ini, jalankan `claude mcp remove --scope project linmas` dari direktori proyek untuk scope project, atau `claude mcp remove --scope user linmas` dari home dengan direktori konfigurasi Claude yang sama untuk scope global. Jika proyek berpindah, runtime berubah, atau runtime lama perlu dimigrasikan, cadangkan path MCP yang disebutkan installer, hapus entri jika milik checkout ini, lalu ulangi perintah install semula. Skill yang terpasang tetap tersedia. Gunakan `linmas doctor` untuk menemukan path staging yang tertinggal dan pindahkan setelah memastikan path tersebut sudah tidak digunakan.

Smoke test manual pada Claude Code 2.1.332, Linux, dan Node.js 24 menggunakan scope project dan layout runtime berbasis symlink. Claude Code menampilkan tujuh tool. Uninstall menghapus entri `linmas` dan menyisakan `{"mcpServers": {}}` di `.mcp.json`.

Perintah install/uninstall lama tanpa opsi scope dan manifest host versi 1 tetap tersedia. Untuk migrasi Claude global, perintah legacy dan installer managed memakai lokasi yang sama, `$CLAUDE_CONFIG_DIR/skills/<skill>` (default `$HOME/.claude/skills/<skill>`). Arsipkan dan verifikasi direktori serta manifest legacy, hapus entri v1, lalu pasang salinan global managed; menjalankan uninstall legacy setelah install scoped dapat menghapus salinan pengganti. Untuk instalasi legacy Claude Code, buat lalu verifikasi arsip pada sistem POSIX:

```bash
SKILL=linmas-secure-code-reviewer
LEGACY_ROOT="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
BACKUP_DIR="$(mktemp -d)"
mkdir "$BACKUP_DIR/verify"
tar -cpf "$BACKUP_DIR/legacy.tar" -C "$LEGACY_ROOT" "skills/$SKILL" linmas-manifest.json
tar -xpf "$BACKUP_DIR/legacy.tar" -C "$BACKUP_DIR/verify"
diff -r "$LEGACY_ROOT/skills/$SKILL" "$BACKUP_DIR/verify/skills/$SKILL"
cmp "$LEGACY_ROOT/linmas-manifest.json" "$BACKUP_DIR/verify/linmas-manifest.json"
```

Setelah kedua perbandingan sukses, simpan arsip lalu hapus entri v1 legacy dengan memilih Claude dan mengonfirmasi:

```bash
node bin/linmas.mjs uninstall "$SKILL"
test ! -e "$LEGACY_ROOT/skills/$SKILL"
```

Sesudah itu baru pasang dan verifikasi salinan global managed:

```bash
node bin/linmas.mjs install --skill "$SKILL" --agent claude --scope global --method copy --yes
node bin/linmas.mjs doctor --scope global
```

Ulangi pengarsipan dan verifikasi dengan root host legacy Codex yang terdeteksi. Tujuan managed yang sehat tidak membuktikan bahwa edit atau file tambahan legacy sudah disalin; arsip adalah salinan pemulihannya. Jangan memperlakukan lock CLI `skills` atau cache marketplace sebagai state yang dikelola Linmas.

## Instalasi dengan Agent Skills CLI

Jalur yang dikelola ekosistem memiliki lock file dan lifecycle sendiri. Contoh ini mem-pin versi CLI:

```bash
npx --yes skills@1.7.6 add TanKimGwan/linmas --skill linmas-secure-code-reviewer --agent claude-code --copy --yes
npx --yes skills@1.7.6 list --agent claude-code
npx --yes skills@1.7.6 update linmas-secure-code-reviewer --yes
npx --yes skills@1.7.6 remove linmas-secure-code-reviewer --agent claude-code --yes
```

Argumen repository mengikuti ref remote default; pin versi hanya berlaku pada CLI. Jalur ini memasang file skill saja dan tidak mengatur MCP Linmas. Gunakan jalur marketplace Codex di atas untuk plugin dan MCP tools.

Live execution melalui provider Claude adalah surface opt-in yang terpisah. Jalur itu membutuhkan `ANTHROPIC_API_KEY`, model eksplisit melalui `LINMAS_EVAL_MODEL` atau CLI, serta konfirmasi sebelum input yang disebutkan keluar dari komputer. Instalasi skill tidak mentransmisikan data review. Pada paket 0.9.3 yang dipublikasikan, provider Claude melaporkan `authMode` sebagai `api-key`, nilai yang ditolak validator capsule, sehingga review Claude yang membuat capsule (`--capsule` di CLI atau `linmas_review_execute` di MCP) gagal validasi capsule setelah provider merespons. Source checkout ini melaporkan `apiKey`, yang diterima validator.

## Menggunakan Linmas dengan Gemini atau AI coding agent lain

Linmas saat ini tidak mengubah konfigurasi Gemini atau agent lain yang belum terdaftar. Jika agent mendukung instruksi Markdown persisten atau direktori bergaya Agent Skills, Anda dapat mengimpor atau mengadaptasi file canonical yang relevan dari `skills/linmas-*/SKILL.md` secara manual.

Perlakukan jalur ini sebagai kompatibilitas instruksi portabel, bukan integrasi native yang sudah diverifikasi. Agent harus mempertahankan persyaratan otorisasi, evidence, consent, dan human review Linmas. Native provider execution dan tujuh MCP tool Codex tidak otomatis tersedia hanya dengan menyalin file skill.

## Menggunakan Linmas dari CLI

Siapkan review lokal tanpa mengirim data ke provider:

```bash
linmas review \
  --skill linmas-secure-code-reviewer \
  --input patch.diff
```

Jalankan demo judge deterministik:

```bash
npm run demo:judge
```

Bandingkan dua Review Capsule lokal:

```bash
linmas review compare before.json after.json
```

Buat dan verifikasi proof bundle yang memuat keputusan human reviewer:

```bash
linmas proof create review-capsule.json --bundle proof-bundle
linmas proof verify proof-bundle
```

Provider-backed review dipisahkan secara sengaja. Jalur ini memerlukan provider, model yang dipilih secara eksplisit bila diperlukan, dan acknowledgement `--yes` bahwa input keluar dari komputer:

```bash
linmas review \
  --skill linmas-secure-code-reviewer \
  --input patch.diff \
  --provider codex \
  --model gpt-5.6-sol \
  --policy baseline-appsec \
  --capsule review-capsule.json \
  --yes
```

Jangan gunakan live review dengan secret atau data yang tidak berwenang untuk ditransmisikan.

## Menggunakan Linmas di Codex

Setelah plugin dipasang dan task baru dimulai, minta Codex melakukan review defensif yang bounded. Contoh:

```text
Gunakan Linmas secure code review untuk menganalisis patch ini terhadap risiko SQL injection.
Review hanya patch yang diberikan, tulis evidence dan precondition, dan pertahankan hasil sebagai advisory.
Jangan menjalankan provider atau mengirim data sebelum saya memberikan konfirmasi eksplisit.
```

Untuk pertanyaan arsitektur:

```text
Gunakan Linmas security domain router, lalu specialist terbaik, untuk mereview trust boundary cloud ini.
Nyatakan asumsi, konteks yang masih kurang, dan deterministic checks. Human review tetap wajib.
```

MCP tool offline menjaga pekerjaan tetap lokal. Write dan transmisi provider memiliki consent gate eksplisit yang terpisah. Output tool tidak pernah mengklaim approval, certification, remediation, atau bukti bahwa software aman.

Native MCP menerima nama specialist canonical dan alias legacy yang terdokumentasi. Error MCP memiliki schema version, field/reason yang aman, retryability, dan status transmisi. Error provider dibedakan menurut kelas kegagalan tanpa mengembalikan credential, input review, raw stderr, atau response provider.

## Memilih dan menggunakan setiap skill

Di Codex, panggil skill menggunakan nama lengkap bernamespace, misalnya `linmas:linmas-secure-code-reviewer`. Pada managed skill Claude Code, skill yang sama biasanya muncul tanpa namespace plugin sebagai `linmas-secure-code-reviewer`. Untuk Gemini atau agent lain, cara memanggilnya bergantung pada mekanisme pemuatan instruksi Markdown yang diimpor manual; parity native tidak diklaim.

Setiap prompt pemula sebaiknya memuat empat hal:

1. nama skill yang tepat;
2. scope berwenang dan materi yang akan direview;
3. pertanyaan atau keputusan yang membutuhkan bantuan; dan
4. bentuk output serta safety boundary yang diharapkan.

Jangan tempel credential, token, private key, atau data yang tidak berwenang untuk dibagikan. Contoh di bawah bersifat advisory dan read-only. Ganti teks dalam tanda kurung siku dengan materi Anda sendiri yang sudah disanitasi dan memang boleh direview.

### 1. Security Domain Router

Gunakan `linmas-security-domain-router` ketika Anda belum tahu specialist yang tepat atau permintaan menyentuh beberapa domain keamanan.

**Contoh kasus:** Anda menambahkan file upload, object storage, dan malware scanning ke sebuah API, tetapi belum tahu harus memulai dari review kode, cloud, atau arsitektur.

```text
Gunakan `linmas:linmas-security-domain-router`.

Scope berwenang: ringkasan desain terlampir untuk fitur file upload baru kami.
Tentukan specialist Linmas yang harus mereview lebih dulu. Jelaskan alasannya, sebutkan satu skill alternatif jika scope berubah, dan tulis input yang masih perlu saya berikan.
Jangan mengubah file, menjalankan test, atau memanggil provider live.
```

**Hasil yang diharapkan:** satu skill terbaik, alasan pemilihan, satu alternatif yang relevan, dan konteks berikutnya yang perlu dikumpulkan. Dari source checkout ini, router menyebut paling banyak satu skill utama dan satu alternatif. Jika domain, target, dan tujuan sama sekali tidak diketahui, router tidak memberi rekomendasi dan hanya mengajukan pertanyaan klarifikasi.

### 2. Secure Code Reviewer

Gunakan `linmas-secure-code-reviewer` untuk kode aplikasi, API, autentikasi, otorisasi, input handling, dependency, dan panduan remediasi aman.

**Contoh kasus:** Sebuah route Express menyusun query SQL dari parameter request dan Anda ingin mereviewnya sebelum merge.

```text
Gunakan `linmas:linmas-secure-code-reviewer`.

Scope berwenang: hanya file `user-route.diff` yang terlampir.
Review alur data dari parameter HTTP ke query database, termasuk risiko injection, authorization, error handling, dan data minimization.
Kembalikan Scope and assumptions, Findings dengan evidence dan severity, Open questions, Recommended deterministic checks, dan Safety boundary. Pisahkan Confirmed finding, Needs validation, dan Recommendation. Jangan mengeksploitasi endpoint atau mengubah patch.
```

**Hasil yang diharapkan:** finding berbasis evidence, remediasi praktis, dan test untuk memverifikasi perbaikan.

### 3. Cloud Hardening Architect

Gunakan `linmas-cloud-hardening-architect` untuk IAM AWS, Azure, atau GCP, batas akun, jaringan, workload identity, logging, encryption, dan cloud guardrail.

**Contoh kasus:** Tim berencana menjalankan API pada AWS ECS di belakang ALB dengan RDS dan S3.

```text
Gunakan `linmas:linmas-cloud-hardening-architect`.

Scope berwenang: arsitektur staging AWS terlampir yang mencakup internet-facing ALB, ECS, RDS, S3, dan IAM role yang tercantum.
Review identity boundary, public exposure, segmentation, secret, logging, encryption, blast radius, rollout, dan rollback. Tandai asumsi yang membutuhkan evidence akun atau region.
Kembalikan finding yang diprioritaskan dan deterministic validation checks. Jangan terhubung ke AWS atau mengubah resource cloud.
```

**Hasil yang diharapkan:** rencana hardening cloud terurut dengan gap evidence dan pemeriksaan rollout yang aman.

### 4. Controls Compliance Reviewer

Gunakan `linmas-controls-compliance-reviewer` untuk pemetaan kontrol SOC 2, ISO 27001, HIPAA, atau PCI-DSS, kecukupan evidence, audit readiness, dan perencanaan gap.

**Contoh kasus:** Anda memiliki dokumen policy MFA, export quarterly access review, dan catatan restore test backup untuk readiness review SOC 2.

```text
Gunakan `linmas:linmas-controls-compliance-reviewer`.

Scope berwenang: indeks evidence tersanitasi yang terlampir untuk periode readiness SOC 2 kami dari [tanggal mulai] sampai [tanggal selesai].
Petakan evidence yang tersedia ke kontrol terkait, bedakan dokumen yang hilang dari kontrol yang gagal, tentukan evidence owner dan metode verifikasi, lalu buat daftar gap yang diprioritaskan.
Jangan mengklaim certification atau compliance. Jangan mengarang atau mengubah evidence.
```

**Hasil yang diharapkan:** control map dan gap yang jujur berdasarkan evidence, bukan approval audit.

### 5. Detection Rules Engineer

Gunakan `linmas-detection-rules-engineer` untuk rule SIEM, kebutuhan telemetry, pemetaan ATT&CK, threat hunt, tuning alert, false positive, dan desain detection-as-code.

**Contoh kasus:** Anda ingin mendeteksi kegagalan sign-in berulang yang dilanjutkan dengan sign-in berhasil dari lokasi baru.

```text
Gunakan `linmas:linmas-detection-rules-engineer`.

Scope berwenang: schema authentication event tersanitasi dan lima sample event dari SIEM staging kami yang terlampir.
Rancang detection vendor-neutral untuk kegagalan berulang yang diikuti login berhasil dari lokasi baru. Nyatakan telemetry prerequisite, ATT&CK mapping, logika rule, kemungkinan aktivitas benign, field untuk tuning, validation fixture, alert owner, dan response path.
Jangan mengklaim coverage tanpa evidence dan jangan deploy rule.
```

**Hasil yang diharapkan:** logika detection yang dapat diuji, blind spot yang diketahui, dan promotion checklist.

### 6. Exploit Validation Specialist

Gunakan `linmas-exploit-validation-specialist` hanya untuk lab, staging, CTF, atau lingkungan riset yang mendapat otorisasi eksplisit dan membutuhkan validasi kelemahan secara terbatas.

**Contoh kasus:** Review internal mencurigai SSRF pada service staging terisolasi dan pemiliknya membutuhkan rencana validasi dengan dampak paling kecil.

```text
Gunakan `linmas:linmas-exploit-validation-specialist`.

Scope berwenang: service staging terisolasi `staging.example.invalid`, dimiliki tim kami, selama window yang disetujui [waktu]. Dugaan masalah adalah SSRF pada fitur URL preview.
Buat rencana validasi non-destruktif yang menyatakan hipotesis, batas proof minimum, precondition, evidence yang harus direkam, stop condition, remediasi, dan kriteria retest.
Jangan mengirim request, memberikan panduan persistence atau stealth, mengakses credential, atau mengeksekusi payload.
```

**Hasil yang diharapkan:** rencana validasi bounded; tidak ada interaksi target kecuali diotorisasi terpisah dan dijalankan melalui proses yang dikendalikan manusia.

### 7. Incident Triage Lead

Gunakan `linmas-incident-triage-lead` untuk klasifikasi security event aktif, preservasi evidence, perencanaan containment, koordinasi investigasi, recovery, dan tindak lanjut post-incident.

**Contoh kasus:** Scanner repository melaporkan bahwa sebuah token GitHub mungkin pernah masuk commit.

```text
Gunakan `linmas:linmas-incident-triage-lead`.

Scope berwenang: alert yang sudah disensor, timestamp commit, dan ringkasan access log repository kami yang terlampir. Perlakukan nilai credential sebagai secret dan jangan pernah menampilkannya kembali.
Buat initial severity assessment, timeline fact-versus-hypothesis, volatile evidence checklist, opsi containment beserta trade-off operasional, owner, communication cadence, dan langkah validasi berikutnya.
Jangan mencabut credential, menghapus history, menghubungi pihak luar, atau mengubah evidence.
```

**Hasil yang diharapkan:** rencana triage yang tenang, menjaga evidence, serta memiliki owner dan decision point yang jelas.

### 8. Secure Systems Architect

Gunakan `linmas-secure-systems-architect` untuk trust boundary lintas sistem, model identity dan authorization, data flow, multi-tenancy, control placement, dan secure failure mode.

**Contoh kasus:** Anda merancang SaaS multi-tenant dengan API, background worker, PostgreSQL, dan object storage.

```text
Gunakan `linmas:linmas-secure-systems-architect`.

Scope berwenang: arsitektur pra-implementasi terlampir untuk SaaS multi-tenant kami.
Petakan trust zone, identity, tenant context, alur data sensitif, privileged path, integrasi eksternal, dan failure mode. Identifikasi risiko arsitektur serta kontrol yang harus ada pada kode, infrastruktur, dan monitoring, lengkap dengan downstream owner dan deterministic checks.
Pertahankan hasil pada level design review; jangan implementasikan atau deploy perubahan.
```

**Hasil yang diharapkan:** architecture threat model yang mengubah trust assumption menjadi keputusan kontrol yang dapat diuji.

### 9. Security Operations Lead

Gunakan `linmas-security-operations-lead` untuk monitoring plan, operational hardening, alert ownership, escalation path, runbook, kesehatan telemetry, dan workflow vulnerability management.

**Contoh kasus:** Service pembayaran baru membutuhkan rencana operasi keamanan sebelum masuk production.

```text
Gunakan `linmas:linmas-security-operations-lead`.

Scope berwenang: deployment dan operations plan terlampir untuk service pembayaran baru kami.
Rancang kebutuhan minimum monitoring, log retention, hardening, escalation, dan recovery runbook. Untuk setiap alert yang disarankan, sebutkan signal, threshold, owner, response action, evidence requirement, dan langkah operasional yang aman untuk rollback.
Jangan mengubah infrastruktur, mengaktifkan alert, atau mengklaim monitoring coverage yang belum diuji.
```

**Hasil yang diharapkan:** runbook SecOps yang dapat dijalankan dengan owner dan response path untuk setiap alert.

### 10. Smart Contract Reviewer

Gunakan `linmas-smart-contract-reviewer` untuk review kode Solidity atau Web3 yang berwenang, analisis asset flow, protocol invariant, access control, external call, oracle assumption, dan keamanan upgrade.

**Contoh kasus:** Vault Solidity lokal memiliki fungsi withdrawal dan jalur admin upgrade yang perlu direview sebelum deployment.

```text
Gunakan `linmas:linmas-smart-contract-reviewer`.

Scope berwenang: commit [hash] dari kontrak Solidity terlampir pada project test lokal; tidak ada kontrak deployed atau live network dalam scope.
Review asset flow, state transition withdrawal, reentrancy, privileged role, initialization, upgrade, external call, dan protocol invariant. Kembalikan finding berbasis evidence, regression atau invariant test yang aman, remediasi, dan asumsi yang memerlukan validasi chain state.
Jangan mengirim transaksi, deploy exploit code, atau berinteraksi dengan live network.
```

**Hasil yang diharapkan:** review protocol risk secara read-only dengan validation test yang aman dan tanpa tindakan on-chain.

### 11. Threat Research Analyst

Gunakan `linmas-threat-research-analyst` untuk analisis IOC yang diberikan, campaign hypothesis, ATT&CK mapping, source confidence, intelligence brief, dan handoff berorientasi detection.

**Contoh kasus:** SOC Anda memiliki daftar domain, file hash, dan observasi email phishing yang sudah disanitasi dari kasus internal.

```text
Gunakan `linmas:linmas-threat-research-analyst`.

Scope berwenang: daftar IOC dan source note tersanitasi yang terlampir dari kasus phishing internal kami.
Normalisasikan indikator, pisahkan observation dari hypothesis, nilai source confidence dan umur indikator, petakan behavior yang didukung evidence ke ATT&CK, identifikasi benign lookalike, lalu buat bounded hunt lead dan handoff ke detection engineering.
Jangan query layanan eksternal, berinteraksi dengan infrastruktur, mengidentifikasi korban, atau membuat high-confidence attribution dari satu signal.
```

**Hasil yang diharapkan:** defensive intelligence brief dengan confidence score dan langkah berikutnya yang actionable tetapi tetap bounded.

## Verifikasi setelah instalasi

Periksa plugin dan versinya:

```bash
codex plugin list
```

Entry yang diharapkan:

```text
linmas@linmas  installed, enabled  0.8.0
```

Jika instalasi baru belum ter-discovery pada task berjalan, restart Codex desktop/app-server dan buat task baru. Lalu minta Codex menampilkan skill atau MCP tool Linmas.

## Troubleshooting

### `linmas@linmas` tidak ditemukan

Marketplace GitHub harus ditambahkan secara terpisah pada setiap komputer. Jika
belum dikonfigurasi, tambahkan source dengan ref bergerak lalu pasang plugin:

```bash
codex plugin marketplace add TanKimGwan/linmas --ref main
codex plugin add linmas@linmas
```

Jika `linmas` sudah terdaftar, gunakan `codex plugin marketplace upgrade linmas`
alih-alih menambahkannya untuk kedua kali. Jika source dipin ke `v0.7.0`, ikuti
[migrasi pinned](releases/0.8.0.md#upgrade-070--080) agar marketplace lama
dihapus sebelum ditambahkan ulang dengan `--ref v0.8.0`.

Jika pencarian dilakukan dari Plugins Directory Codex, Linmas mungkin belum terlihat karena marketplace GitHub publik dan katalog global resmi merupakan dua jalur distribusi yang berbeda.

### Plugin terpasang tetapi skill atau MCP tool tidak muncul

Restart Codex desktop/app-server dan buat task baru. Child process app-server yang lama dapat masih memakai cache lama.

### npm melaporkan engine tidak didukung

Pasang Node.js 24 atau lebih baru, lalu periksa:

```bash
node --version
```

### ChatGPT tidak menemukan Linmas di katalog plugin

Hal itu memang diharapkan untuk release ini. Linmas saat ini adalah plugin Git marketplace Codex. Integrasi ChatGPT memerlukan ChatGPT App hosted atau remote MCP deployment terpisah.

## Dokumentasi terkait

- [Linmas Usage Guide — English](USAGE.md)
- [README](README.md)
- [Contributing](CONTRIBUTING.md)
- [Security policy](.github/SECURITY.md)

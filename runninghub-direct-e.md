# Vanta • Tekstur E di RunningHub

VANTA-RH-E60-20261214, 14 Desember 2026 WIB. Acuan H3 berasal dari commit acfd1b02b5a86b66f1c12b312ca6501e11b70c62, versi akatz-v1.5-texture-e-direct.1+vast-rife60.1. Versi awal memakai +runninghub.1. Versi dengan acuan tubuh otomatis memakai +runninghub.2. E asli 10 Desember tetap acuan wajah dan gerak. Penerimaan visual oleh pemilik dicatat terpisah.

## E60-VANTA-ACUAN-20261215 · Acuan Foto

**Jalur aktif untuk Standard dan Plus.** Buka Motion Control, pilih **Akatz V1.5 · Tekstur E · Acuan Foto**, unggah satu foto dan satu video, lalu pilih **Generate di RunningHub · 60 FPS**. Simpan Canvas bersifat opsional. Pilih satu subjek dengan bahu dan badan terlihat. Durasi berasal dari video. Ukuran keluaran mengikuti rasio foto. Informasi revisi 14 Desember di bawah mencatat perilaku sebelumnya.

- Generate, simpan Canvas dengan referensi dan unduh JSON dengan referensi menggunakan persiapan `visible-body.3`. Foto utuh dan area tubuh yang terlihat masuk ke setiap segmen. Salinan RGB mempertahankan urutan bingkai dan audio. Tanda gelap serta proporsi tubuh yang terbawa dari video masih mungkin muncul. Bila verifikasi acuan gagal, Vanta berhenti sebelum mengirim media atau membuat tugas.
- Node 1000 menjadi sumber nama berkas bagi audio dan segmen berikutnya melalui 200. Pelepasan H3 di 760059, RIFE di 760060, keluaran dan arsip tetap sama. Nama riwayat baru berakhir dengan **Acuan Foto**. Pemantauan tetap mengenali nama lama.
- Saat membangun image, `scripts/install-e60-models.py` memeriksa checksum dan membuka kedua model. Tidak ada unduhan model saat pengguna mengunggah media. Untuk pengembangan lokal ikuti petunjuk Python dan lokasi model di bawah.
- Uji sebelumnya di Canvas Standard menghasilkan MP4 1080 × 1920, 60 FPS. Untuk masukan yang sama, pemeriksaan sebelum rilis membandingkan 80 jenis dan ID node serta 140 sambungan menurut nama port dengan tugas Canvas. Nomor slot dinamis editor dapat berubah. Uji ini tidak menjalankan render baru. Penerimaan visual dan pengujian beban Plus tetap terpisah.
- Pemulihan dilakukan dengan mengembalikan versi aplikasi sebelumnya. Pengaturan lama untuk uji Canvas sudah tidak mengatur alur dengan dua referensi. Jangan pindahkan perubahan ini ke Vast sebelum hasil diterima pemilik.

## E60-MEM-20261214 · Pelepasan model sebelum RIFE

Uji Standard revisi kedua terputus saat server RunningHub restart. Jejak terakhir teramati di RIFE. Laporan penyedia tidak memastikan penyebab restart atau kondisi memori mesin.

- Revisi `+runninghub.3` menyisipkan satu `VRAM_Debug` KJNodes 760059 di jalur IMAGE terakhir setelah dekode dan pemotongan. Masuk melalui `image_pass` di port 4, keluar melalui `image_pass` di port 1 menuju RIFE 760060. Pada satu jendela sumbernya ImageCrop. Pada beberapa jendela sumbernya ImageBatch terakhir. RIFE harus menunggu tahap ini, termasuk saat hasil diambil lewat arsip atau PNG.
- Aktifkan `unload_all_models`, `gc_collect` dan `empty_cache`. Frame yang masih dipakai tetap membutuhkan memori. Bila penyedia mengirim dua angka VRAM bebas lewat peristiwa `executed`, Vanta mencatat `rife_vram` dalam byte. Selisihnya mencakup semua tindakan node. Ketiadaan data tidak berarti nol. Tugas yang dimulai langsung di Canvas tidak membuka pemantau Vanta.
- Pada impor manual, periksa tiga nilai loader, yaitu jumlah frame, posisi awal dan interval pengambilan. Ekspor Canvas menulis widget VHS lengkap dalam urutan asli agar angka tidak berpindah kolom. Contoh 360 frame memakai pasangan awal dan panjang 0/124, 119/124 dan 238/122, dengan interval 1. Sisa bersih setelah pemotongan 124 + 119 + 117. Pada salinan yang disimpan ulang editor menampilkan 24, 60, skala 1 dan flownet.pkl. Batch 2 dan FP16 tetap diminta dalam graf eksekusi Vanta, tetapi belum terbaca kembali dari editor.
- Untuk membandingkan dengan b667664, sambungkan kembali input gambar 760060 ke sumber gambar 760059, lalu keluarkan 760059 dari salinan pemeriksaan. Semua node, nilai dan sambungan graf eksekusi yang tersisa harus cocok. Simpan acuan lama. Batalkan revisi ini di Git untuk kembali ke +runninghub.2 bila perlu. Jangan mengirim ulang tugas lama secara otomatis.

## E60-TUBUH-20261214 · Riwayat acuan tubuh versi kedua

Uji pemilik atas versi pertama menerima konsistensi wajah untuk pembanding. Tampilan tubuh dari video masih terbawa di segmen lanjutan. Pertahankan E asli dan versi pertama untuk pembandingan. Revisi kedua belum menghasilkan MP4 yang dapat dinilai.

- Ketika kedua media dipilih, `prepareDirectEInput` menjalankan YuNet lokal pada foto yang orientasinya sudah dibaca Vanta. Tidak ada analisis pose video. Jika ada satu wajah yang cukup jelas dan ruang di bawah dagu, `bodyView` memperkirakan area tubuh menurut posisi dan ukuran wajah. Perkiraan ini bisa meleset pada posisi miring, tubuh tertutup atau potret yang terpotong.
- `bindPhotoBodyReference` menghubungkan 30 → ImageCrop 35 → ImageScale 36 bila ukuran perlu dikurangi → `ref_images.ref_image_2` di setiap MiniMaxH3ReferenceToVideo. Ukuran acuan kedua kelipatan 32, rasio tetap dan luas maksimal 262.144 piksel. Node 87 menandai acuan ini sebagai detail dari foto yang sama. Node 86 tetap mendeskripsikan foto utuh. Tidak ada tambahan sampler atau pengaturan ulang pose. Referensi kedua tetap memerlukan pemrosesan H3.
- Template kosong tetap memakai foto utama saja. Saat area tubuh belum bisa dipilih, Vanta memakai graf foto utuh sebelumnya. Unduhan JSON dan penyimpanan Canvas menyatakan apakah acuan tubuh aktif. Ekspor harus diulang dari Vanta saat foto berganti. Label tugas berakhiran **Acuan tubuh** jika input kedua aktif. Jejak waktu per node bergantung pada data progres yang disediakan RunningHub.
- Untuk Vast, setelah hasil visual diterima, pindahkan cabang foto berikut pemeriksaan ukuran dan instruksi yang sama ke pembangun bersama. Cocokkan port acuan kedua pada seluruh segmen, perbarui versi dan anggaran memori. Saat ini graf Vast dan pencarian GPU tetap memakai versi sebelumnya.
- Uji berikutnya perlu memeriksa bentuk tubuh dan detail kulit sebelum serta sesudah setiap sambungan, termasuk 5,17 dan 10,13 detik pada klip 15 detik. Ketiga PNG berasal dari sesudah RIFE. Catat hasil yang belum dapat diisolasi bila video 24 FPS tidak tersedia.

## Penggunaan

- Buka Motion Control lewat /?workflow=runninghub-e60. Pilih **Akatz V1.5 · Tekstur E · Acuan Foto** berlabel RunningHub. Kartu Character Swap lama dan pilihan Vast tetap tersedia.
- Untuk membuka salinan di Canvas, pilih foto dan video di Vanta, lalu **Simpan ke RunningHub dengan referensi**. Vanta menyusun graf baru sesuai kedua berkas, termasuk orientasi, rasio, segmen, suara dan panduan foto. Buka ID hasil di akun RunningHub yang dipilih untuk menguji. Simpan tidak memanggil submit. Jangan memulai render dari dua tempat.
- Tanpa berkas, **Simpan template ke RunningHub** menyimpan salinan kosong untuk potret 1080 × 1920, video 15 detik pada 24 FPS dengan audio. **Unduh JSON** berisi graf tanpa isi foto atau video. Saat impor manual, masukkan foto di 30 dan panduan 24 FPS yang sudah diproses di 1000. JSON tidak menyertakan panduan ini. Gunakan tombol Simpan dengan referensi untuk mengirim keduanya. Node 200 menyebarkan nama video. Ukuran dan durasi sudah dihitung ketika ekspor. Pemilihan media baru di Canvas saja tidak menghitung ulang segmen atau kecocokan foto.
- Tombol Generate di Vanta memakai satu tugas RunningHub, Standard atau Plus, tanpa penyewaan Vast. Tugas yang dimulai langsung di editor RunningHub dikelola di akun tersebut. Untuk riwayat dan unduhan otomatis di Vanta, mulai pengujian dari Vanta.
- Batas perencanaan 6–3592 frame H3. Pekerjaan panjang dapat melewati memori atau waktu yang tersedia pada mesin RunningHub. Tidak ada jaminan waktu, kredit atau hasil visual.

## Pemetaan dan jalur kembali

Sumber bersama adalah vast/texture-e.js. Gunakan prepareMedia, texturePlan dan textureDelivery untuk memeriksa ulang graf. h3-akatz-direct-e.js memetakan penyedia. runninghub-direct-e-canvas.js menyusun Canvas dari graf tersebut. Kunci Vanta minimaxH3Akatz, resep turbo8-direct-e60. Jangan mengganti resep historis turbo8-calibrated.

| Fungsi | RunningHub | ComfyUI Vast |
|---|---|---|
| Karakter | 30 memberi 86 foto untuk deskripsi. 85 memuat model, 87 menyusun prompt. 31–34 menyesuaikan foto sesuai kebutuhan. Semua segmen mendapat referensi foto. | Pertahankan cabang foto dan prompt dari graf bersama. ImageScale hanya di sisi masukan. |
| Bobot | 6 dan 7 memakai RHLoraLoader dengan receipt terverifikasi. Turbo8 FL2V serta Character Swap V1.5, strength model 1 dan clip 0. | Kembalikan LoraLoader dan nama model lokal terverifikasi. Jangan menyalin receipt. |
| Gerak | VHS_LoadVideo per jendela membaca video langsung pada 24 FPS. Vanta menormalkan waktu ke CFR H.264 CRF 12, lalu mengodekan panduan RGB CRF 10 dengan audio AAC stereo 48 kHz bila ada. Setiap loader merujuk berkas yang sama. | LoadVideo, VantaEDriver dan VantaEWindow membaca video sumber tanpa salinan H.264 antara. Pertahankan waktu, orientasi, rasio dan seluruh bingkai. |
| H3 | b+5 menerima gambar, video dan audio bila tersedia. b adalah basis segmen dari turbo8TemporalPlan. 8 memakai shift video 6 dan audio 3. 40–41 memakai er_sde, normal dan 8 langkah. CFG 1. Seed b+16 memasok bilangan bulat ke b+9. | Gunakan seed numerik yang sama. Dilarang mengganti video dengan pose, mask atau foto subjek dari video. |
| Kontinuitas | 1008 memasang foto pertama. b+7 menerima keluaran sampler sebelumnya, 5 frame konteks. b+8 untuk audio lanjutan di indeks 5. Skema RH hanya mengekspos context_length dan audio_context_length. | Pertahankan hold=pinned, geiru_drop=false dan sound_release=12 di Vast. Kesamaan perilaku internal versi RH belum terukur. |
| Panduan tambahan | 700000+i meneruskan MiniMaxH3AddGuide ke kedua input CFG jika terjadi kecocokan kuat tiga frame setelah gerak. Gunakan foto asli. Tanpa kecocokan, tidak ada node ini. | e_guide_i dan pemilih di vast/e-guides.js. Gunakan indeks lokal sesuai awal jendela. |
| Sambungan | Jendela 124, langkah 119. b+1–3 hanya mengisi ekor yang kurang. b+14 mengambil frame valid, b+15 membuang border. ImageBatch merangkai hasil. | VantaStoreSegment menyimpan segmen dan memotong konteks di disk. Jangan tambahkan duplikat pada jendela penuh. |
| Keluaran | 760060 RIFEInterpolation 24 ke 60, skala 1, batch 2, FP16, flownet.pkl. 490 MP4, 493 VideoCombineV2 ke 494 dan 496 untuk arsip, 5108 tiga PNG. Audio utama dari 50 bila ada. | VantaRifeEncode memproses bertahap. Pertahankan RIFE, audio sumber dan piksel keluaran native. Tidak ada upscale atau refine keluaran. |

## Pemeriksaan dan revisi

- node scripts/test-rh-direct-e.mjs memeriksa dimensi, 109 graf dan 22.073 tautan, dengan audio, tanpa audio, segmen pendek dan panduan bersyarat. Gunakan juga npm run check dan node scripts/test-vast-browser.mjs. Pengujian otomatis memakai simulasi untuk layanan penyedia.
- Perbandingan lokal dua referensi yang diizinkan memakai 206 dan 360 frame sumber. Target 515 dan 900 frame RIFE. Kedua graf dasar sama dengan arsip Vast. Keduanya memakai acuan tubuh tanpa panduan pose tambahan pada waktu tertentu. Simulasi tidak menilai tekstur.
- Perbaikan saat audit meliputi isolasi direktori video tiap permintaan, format foto asli ketika tidak dikonversi dan prefiks PNG agar arsip tetap dikenali tanpa ID node.
- Untuk setiap uji berikutnya, rekam ID privat, versi, Canvas yang digunakan, dimensi input, FPS, audio, seed, posisi guide, waktu, tagihan dan penilaian awal, sambungan, tengah, akhir. Periksa wajah, tubuh, pakaian, tekstur, senyum, kedip, kamera, sinkronisasi audio dan unduhan.
- Bandingkan ekspor Canvas sebelum dan sesudah perubahan menurut ID, tipe, input, port dan nilai widget. Pindahkan hanya perubahan semantik yang disetujui ke pembangun bersama. Biarkan pembaca, LoRA, penyimpanan segmen dan encoder spesifik penyedia terpisah. Jalankan tes dan catat hasil sebelum promosi.
- Pemulihan cukup pilih kartu lama atau batalkan perubahan RunningHub di Git. Jangan menghapus Canvas lama, mengubah pilihan GPU, menjalankan percobaan berbayar atau menimpa hasil yang diterima ketika memindahkan perubahan.

## Pemulihan impor Canvas

RunningHub dapat memberikan ID sebelum draf berisi graf. Vanta menyimpan ID impor beserta hash graf sebelum pemeriksaan, memastikan pemiliknya, melengkapi draf kosong dan memeriksa kembali setiap tipe, port, widget serta sambungan. Saat impor sebelumnya sudah mengembalikan ID template tanpa verifikasi, gunakan **Sudah menerima ID template?** lalu **Verifikasi dan selesaikan template** di kartu tanpa media. Jalur ini tidak pernah membuat ID baru. Jika isi berbeda atau ada edit, hentikan dan bandingkan graf sebelum melanjutkan. Saat dipanggil dengan referensi, jalur Vanta biasa tetap menghitung ulang graf dari kedua file.

Saat membaca kembali, RunningHub dapat membuang properti link bernilai null pada port yang tidak tersambung. Arsip E asli memiliki 189 port kosong tanpa properti tersebut. Perbandingan menganggap port kosong tanpa link sama dengan link null. ID, nama, tipe, nilai widget, port, tautan aktif dan kedua ujungnya tetap diperiksa. Jangan menghapus kabel aktif agar validasi lewat.

## E60-TUBUH-INPUT-20261214 · Salinan gerak untuk uji Canvas

Uji Standard revisi memori selesai dalam 24 menit 5 detik. VRAM bebas naik dari 6,46 ke 19,27 GiB sebelum RIFE. Hasil 60 FPS berisi 898 frame dari target nominal 900. Penanda kulit dari video masih muncul di sekitar detik 5,35. Simpan Canvas ini sebagai pembanding.

Uji terpisah `waist-rgb.1` memproses salinan RGB sesudah konversi ke 24 FPS. Kedua acuan foto, pergerakan dari tiap frame video, sambungan antarsegmen, model, prompt, seed, pelepasan memori, RIFE dan keluaran tetap memakai graf revisi memori. Audio AAC disalin. Detektor lokal membantu menentukan area tubuh dan bagian yang tertutup tangan. H3 hanya menerima RGB dan acuan foto. Titik posisi tidak diunggah.

- Jalankan di lingkungan uji dengan Python yang memuat MediaPipe 0.10.32, OpenCV, NumPy dan Pillow, serta FFmpeg dan FFprobe. Tentukan `VANTA_FACE_PYTHON` jika lokasinya berbeda dari `/opt/vanta-face/bin/python`.
- Tempatkan [pose_landmarker_lite.task](https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task) dan [selfie_multiclass_256x256.tflite](https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_multiclass_256x256/float32/1/selfie_multiclass_256x256.tflite) di `VANTA_E60_MODELS` atau `/opt/vanta-face`. Skrip memeriksa SHA-256 sebelum membuka model. Tidak ada unduhan otomatis pada saat pembuatan Canvas.
- Pada 14 Desember, `VANTA_RH_E60_TORSO_TEST=1` membatasi uji pada penyimpanan Canvas. Variabel ini telah dihapus.
- Periksa `extra.vanta_export.torso_input`. Nilai `tracked` menghitung frame dengan area pinggang terdeteksi, `active` menghitung frame yang melewati ambang koreksi warna, dan `filled` mencatat perkiraan posisi pada celah singkat. Nilai `correction` adalah batas penyesuaian geometri berdasarkan median per klip. Tidak satu pun mengukur kemiripan hasil render.
- Uji ini ditujukan untuk satu subjek dengan pinggang terlihat. Warna tinta dan kain yang mirip, tangan, pencahayaan dan putaran tubuh dapat mengganggu hasil. Persiapan berhenti sebelum unggah bila pelacakan atau pemeriksaan media gagal. Jalankan `node scripts/test-rh-direct-e.mjs` untuk menguji kasus sintetis tanpa mengirim tugas. Periksa hasil Standard penuh secara terpisah sebelum memakai jalur ini di produksi.

### Uji lanjutan lokal

Uji Standard versi `waist-rgb.1` selesai dalam 24 menit. Tanda besar berkurang tetapi ada tanda kecil di awal dan proporsi belum stabil. Tetap gunakan commit 7597469 untuk mereproduksi versi yang diuji di Canvas. Salinan `waist-rgb.2` dalam cabang ini memperhalus batas gelap dan menambah penyesuaian horizontal di garis bahu. Belum ada render H3 untuk salinan lanjutan ini. Jangan promosikan tanpa pemeriksaan hasil.

## E60-TUBUH-FOTO-20261214 · Tubuh pada foto di setiap segmen

Status pada 14 Desember **uji Canvas**. Dua render Standard sebelumnya menggunakan acuan foto utuh dan bidang kedua hasil perkiraan dari kotak wajah. Pada uji kedua masih ada bekas di awal video. Garis tengah bahu dilindungi dari perubahan dan koreksi di bagian dalam tubuh melemah di garis luar. Menghitung besarnya koreksi belum membuktikan ukurannya berubah.

Pada penyimpanan Canvas uji dengan kedua media, `visible-body.3` memakai batas yang terbaca dari foto setelah orientasi diperbaiki. Ikuti cara aktivasi uji terpisah di atas. Jangan gunakan salinan dari percobaan sebelumnya. Simpan ulang kedua media jika fotonya berubah.

- Foto utuh dari 30 tetap masuk ke jalur E utama. Bidang kedua memakai 35 dan, bila perlu, 36. Cakup bahu, lengan, pakaian sampai bagian tubuh terakhir yang tampak. Ukur batas ini dari foto saja. Pilih kisi kelipatan 32 tanpa memotong batas tersebut, mengubah rasio atau memperbesar bidang kedua. Pertahankan batas luas 512 × 512 untuk acuan tambahan. Hentikan penyimpanan jika tidak ada bidang yang muat.
- Pada setiap segmen, H3 menerima dua tampilan orang yang sama dan urutan video RGB langsung. Perintah di 87 menegaskan peran acuan. Kamera, gerak, ekspresi dan audio tetap dari sumber video. Titik bantu lokal tidak masuk ke H3. Jangan mengganti gerak dengan peta pose.
- Ukuran bahu dan panggul dibandingkan terhadap jarak antartelinga dalam proyeksi gambar. Abaikan ukuran panggul jika tidak cukup terlihat. Koreksi relatif dibatasi 9% per arah untuk seluruh klip. Batas luar tubuh boleh bergerak, termasuk rambut terurai di bahu. Wajah dan tangan yang terdeteksi melintas dilindungi. Jika baju menutup pinggang di foto, koreksi bentuk tetap dapat bekerja tanpa mengarang warna kulit.
- Periksa ulang pasangan frame di waktu yang sama sesudah pengodean panduan. Untuk perbedaan lebar bahu yang cukup besar, hentikan proses sebelum unggah bila median tidak bergerak cukup ke arah foto atau galat median tidak berkurang. Perbandingan ini peka terhadap sudut kepala, posisi tangan dan gerak. Tidak membuktikan hasil H3, ketepatan anatomi atau hilangnya tato.
- Perubahan diaktifkan di Vanta untuk RunningHub mulai revisi 15 Desember di atas.

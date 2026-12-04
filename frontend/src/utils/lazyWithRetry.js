import { lazy } from 'react';

const RELOAD_FLAG = 'chunk-reload-attempted';

/**
 * React.lazy dengan pemulihan saat chunk gagal dimuat.
 *
 * Setelah deploy baru, file chunk lama (nama ber-hash) dihapus dari server.
 * Tab yang masih membuka versi lama akan gagal memuat halaman yang belum
 * pernah dibuka ("Failed to fetch dynamically imported module"). Di kasus itu
 * halaman di-reload sekali agar browser mengambil index.html terbaru.
 * Flag di sessionStorage mencegah reload berulang tanpa henti; jika tetap
 * gagal setelah reload, error diteruskan ke ErrorBoundary.
 */
export default function lazyWithRetry(importer) {
  return lazy(async () => {
    try {
      const module = await importer();
      sessionStorage.removeItem(RELOAD_FLAG);
      return module;
    } catch (error) {
      if (!sessionStorage.getItem(RELOAD_FLAG)) {
        sessionStorage.setItem(RELOAD_FLAG, '1');
        window.location.reload();
        // Tahan render sampai reload terjadi.
        return new Promise(() => {});
      }
      sessionStorage.removeItem(RELOAD_FLAG);
      throw error;
    }
  });
}

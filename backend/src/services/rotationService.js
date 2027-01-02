const { AppError } = require('../utils/AppError');
const prisma = require('../utils/database');
const { isWeeklyOffDay } = require('../utils/weeklyOffDay');
const { joinJobdesks, splitJobdesk, isMainAndSupport } = require('../utils/jobdesk');
const { offDaysOfRequest } = require('../utils/approvedOffDays');
const { loadShiftMapByNumber, parseShiftNumber } = require('../utils/shiftResolver');
const { loadReplacements, ownerOnDate, inactiveDatesInWeek } = require('../utils/employeeReplacement');

/**
 * Rotation Service
 * Handles position-based circular shift rotation.
 *
 * Aturan rotasi: urutan roster (orderIndex) digeser `step` posisi SETIAP MINGGU.
 *   idx(week) = (anchorIndex + jumlahMingguSejakAnchor(week) * step) % totalRoster
 *   Shift 1   = roster[idx .. idx + s1Count - 1]
 *   Shift 2   = sisanya (melingkar)
 *
 * `step` dan `s1Count` dihitung di _shiftSplit(position, totalRoster):
 *   - Posisi mode "jadwalkan semua yang tidak libur" (Dapur/Kitchen):
 *     FLEKSIBEL mengikuti JUMLAH STAFF.
 *       s1Count = ceil(n / 2)   dan   step = s1Count
 *         2 staff -> 1/1      3 staff -> 2/1      4 staff -> 2/2      5 staff -> 3/2
 *     Akibatnya n GENAP tukar penuh tiap Senin, n GANJIL tepat 1 orang bertahan.
 *   - Posisi biasa (mis. Bar): s1Count = step = shift1Capacity yang diatur admin.
 *
 * `idx` dihitung dari TANGGAL minggu tersebut (anchor + jarak minggu), BUKAN
 * disimpan lalu dimajukan tiap generate. Jadi generate ulang untuk minggu/bulan
 * yang sama menghasilkan jadwal identik (idempoten) dan tidak saling menggeser
 * antar bulan.
 *
 * `roster.shiftNumber` TIDAK dipakai untuk menentukan shift hasil generate —
 * hanya sebagai catatan pengaturan admin. Lihat dokumentasi di generateWeek().
 * Pilihan admin ada di `roster.rosterShift` (_planShifts): 1/2 = rolling, mulai bulan
 * di shift itu lalu bertukar tiap Senin; 3 = part time, selalu Shift 3.
 * Roster yang belum punya pilihan sama sekali memakai rotasi antrian di atas.
 *
 * CATATAN: ini berlaku untuk rotasi SHIFT. Rotasi JOBDESK Kitchen (huruf A–D)
 * memakai aturan terpisah — TIDAK `dayOffset % n`. Fase antrian di-RESET setiap
 * tanggal 1 supaya tiap bulan berdiri sendiri (tidak ada koreksi antar bulan).
 * Karena n (staff masuk hari itu) berubah-ubah, pola `n` itu mengacak fase dan
 * satu huruf menumpuk pada orang yang sama (terukur: Oktober 2026, 4 staff
 * komposisi identik → A=10 vs D=6, gap 4). Sekarang tiap staff mengambil paket
 * jobdesk yang hurufnya paling jarang ia pegang dalam BULAN berjalan; `dayOffset`
 * hanya tie-break terakhir. Detail: _assignKitchenByQueue() & _spreadKitchenPackages().
 */

/** Shift part time: tidak ikut rolling. Jam ini dipakai saat Shift 3 belum ada di tabel shifts. */
const PART_TIME_SHIFT = 3;
const PART_TIME_SHIFT_DATA = { name: 'Shift 3 (Part Time)', startTime: '17:00', endTime: '23:00' };

function toDateOnly(date) {
  const d = new Date(date);
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

function addDays(date, days) {
  const d = new Date(date);
  d.setUTCDate(d.getUTCDate() + days);
  return d;
}

/** Get Monday (00:00 UTC) of the week containing `date`. */
function getMonday(date) {
  const d = toDateOnly(date);
  const day = d.getUTCDay(); // 0=Sun, 1=Mon
  const diff = (day === 0 ? -6 : 1 - day);
  d.setUTCDate(d.getUTCDate() + diff);
  return d;
}

/** Format a Date to YYYY-MM-DD (UTC). */
function toISO(date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Circular slice of an array starting at index, length `count`. */
function circularSlice(arr, start, count) {
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push(arr[(start + i) % arr.length]);
  }
  return out;
}

/**
 * Selisih jumlah minggu antara dua tanggal (dihitung dari Senin-nya).
 * Bisa negatif bila `to` lebih awal dari `from`.
 */
function weeksBetween(fromDate, toDate) {
  return Math.round(
    (getMonday(toDate).getTime() - getMonday(fromDate).getTime()) / (7 * 86400000),
  );
}

/** Shift tetap dari input admin: 1, 2, atau null (ikut rotasi). */
function parseRosterShift(value) {
  if (value === undefined || value === null || value === '') return null;
  const shift = Number(value);
  if (![1, 2, PART_TIME_SHIFT].includes(shift)) {
    throw new AppError('Shift roster harus 1 (rolling), 2 (rolling), 3 (part time), atau kosong', 400, 'VALIDATION_ERROR');
  }
  return shift;
}

/** Modulo yang selalu mengembalikan nilai non-negatif. */
function mod(n, m) {
  return ((n % m) + m) % m;
}

/**
 * Empat huruf stasiun dapur yang WAJIB terisi tiap hari operasional (A–D).
 * Lihat JOB_DESK_KITCHEN.md §2d — Helper/Floating ("E") bukan kolom rekap,
 * ia menempel pada Runner (D), jadi tidak pernah dihitung sebagai stasiun
 * yang "belum ada".
 */
const KITCHEN_LETTERS = ['A', 'B', 'C', 'D'];

/** Pembagian jobdesk Dapur menurut jumlah orang yang masuk hari itu. */
const CHECKER_PACK = ['Checker', 'Plating', 'Dishwasher'];
const KITCHEN_FORMATIONS = {
  1: [['Main Cook / Support Cook', ...CHECKER_PACK, 'Runner', 'Helper']],
  2: [['Main Cook / Support Cook'], [...CHECKER_PACK, 'Runner', 'Helper']],
  3: [['Main Cook / Support Cook'], CHECKER_PACK, ['Runner', 'Helper']],
  4: [['Main Cook'], ['Support Cook'], CHECKER_PACK, ['Runner', 'Helper']],
  5: [['Main Cook'], ['Support Cook'], CHECKER_PACK, ['Helper'], ['Runner']],
};


/**
 * Indeks hari DALAM bulan berjalan (tanggal 1 = 0), dipakai sebagai `dayOffset`
 * rotasi jobdesk Kitchen.
 *
 * Berbeda dari hitungan "hari sejak epoch" yang terus berlanjut ke bulan
 * berikutnya, nilai ini di-RESET setiap tanggal 1: fase antrian jobdesk mulai
 * dari nol lagi tiap bulan. Karena penghitung huruf A–D juga di-reset per bulan
 * (_kitchenPeriodKey), satu bulan sepenuhnya berdiri sendiri — tidak ada
 * koreksi otomatis dari ketimpangan bulan sebelumnya, sesuai keputusan desain.
 *
 * Konsekuensi yang disengaja: staff yang menumpuk satu huruf di akhir bulan
 * tidak mendapat kompensasi di bulan depan. Sebagai gantinya, pola rotasi tiap
 * bulan bisa diprediksi dan dinilai berdiri sendiri per periode gajian.
 *
 * Tetap murni fungsi dari tanggal (tidak menyimpan state), jadi generate ulang
 * tanggal yang sama selalu menghasilkan jobdesk yang sama.
 */
function dayOffsetOfMonth(date) {
  return toDateOnly(date).getUTCDate() - 1;
}

class RotationService {
  // ---------- Roster bulanan (snapshot bulan, terpisah dari roster live) ----------

  /** 'YYYY-MM' dari sebuah tanggal (UTC), dipakai menentukan bulan sebuah minggu. */
  _monthISO(date) {
    const d = toDateOnly(date);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  }

  /** Baris snapshot roster untuk satu posisi + bulan, atau null bila belum ada. */
  async _rosterSnapshot(positionId, monthISO) {
    const rows = await prisma.positionRosterMonth.findMany({
      where: { positionId, month: monthISO },
      orderBy: { orderIndex: 'asc' },
      include: { user: { select: { id: true, fullName: true } } },
    });
    return rows.length ? rows : null;
  }

  /**
   * Titik acuan rotasi untuk sebuah bulan snapshot: index 0 di Senin pertama
   * yang minggunya beririsan dengan bulan itu. Dipakai generate + pratinjau
   * supaya bulan snapshot berdiri sendiri (tidak menggantung pada
   * RotationState global yang dipakai bulan berjalan).
   */
  _monthAnchor(monthISO) {
    const [year, month] = monthISO.split('-').map(Number);
    const mondays = this._mondaysOverlappingMonth(year, month - 1);
    return {
      anchorWeekStart: getMonday(mondays.length ? mondays[0] : new Date(Date.UTC(year, month - 1, 1))),
      anchorIndex: 0,
    };
  }

  /**
   * Resolve roster EFEKTIF untuk sebuah minggu (Senin `monday`):
   * - bulan dari Senin punya snapshot -> pakai snapshot (roster bulan itu),
   *   disertai anchor bulan snapshot;
   * - belum ada snapshot -> pakai roster live (perilaku lama).
   *
   * @returns {{ rosters: Array, isSnapshot: boolean, monthISO: string, anchor: object|null }}
   */
  async _resolveEffectiveRoster(positionId, monday) {
    const monthISO = this._monthISO(monday);
    const snapshot = await this._rosterSnapshot(positionId, monthISO);
    if (snapshot) {
      return { rosters: snapshot, isSnapshot: true, monthISO, anchor: this._monthAnchor(monthISO) };
    }
    const raw = await prisma.positionRoster.findMany({
      where: { positionId },
      orderBy: { orderIndex: 'asc' },
      include: { user: { select: { id: true, fullName: true } } },
    });
    // Dedupe roster berdasarkan userId (sama seperti getPosition): entri
    // duplikat legacy akan membuat user dihitung dua kali saat rotasi.
    const seen = new Set();
    const rosters = raw.filter((r) => {
      if (seen.has(r.userId)) return false;
      seen.add(r.userId);
      return true;
    });
    return { rosters, isSnapshot: false, monthISO, anchor: null };
  }

  // ---------- Positions ----------

  async listPositions(includeDetails = true) {
    const positions = await prisma.position.findMany({
      where: { isActive: true },
      orderBy: { name: 'asc' },
    });

    if (!includeDetails) return positions;

    const result = [];
    for (const p of positions) {
      const rosters = await prisma.positionRoster.findMany({
        where: { positionId: p.id },
        orderBy: { orderIndex: 'asc' },
        include: { user: { select: { id: true, fullName: true } } },
      });
      const rotationState = await prisma.rotationState.findFirst({
        where: { positionId: p.id },
      });
      const jobdesks = await prisma.positionJobdesk.findMany({
        where: { positionId: p.id },
        orderBy: [{ orderIndex: 'asc' }, { id: 'asc' }],
      });
      result.push({
        ...p,
        rosters,
        rotationState,
        jobdesks,
      });
    }
    return result;
  }

  async getPosition(positionId, weekStart, monthISO) {
    const position = await prisma.position.findUnique({
      where: { id: positionId },
    });
    if (!position) {
      throw new AppError(`Posisi dengan ID ${positionId} tidak ditemukan`, 404, 'NOT_FOUND');
    }

    const rotationState = await prisma.rotationState.findFirst({
      where: { positionId },
    });

    // Bulan yang diminta (opsional): kembalikan roster EFEKTIF bulan itu
    // (snapshot bila ada, roster live bila belum) supaya UI bisa menampilkan
    // dan mengedit roster bulan depan secara terpisah.
    let rosters;
    let rosterIsSnapshot = false;
    let previewAnchor = null;
    let monthFirstMonday = null;
    if (monthISO) {
      // Senin PERTAMA di dalam bulan itu (bukan Senin dari minggu tanggal 1,
      // yang bisa jatuh di bulan sebelumnya, mis. 2027-01-01 -> 2026-12-28).
      const firstDay = new Date(`${monthISO}-01T00:00:00Z`);
      monthFirstMonday = getMonday(firstDay);
      if (monthFirstMonday < firstDay) monthFirstMonday = addDays(monthFirstMonday, 7);
      const effective = await this._resolveEffectiveRoster(positionId, monthFirstMonday);
      rosters = effective.rosters;
      rosterIsSnapshot = effective.isSnapshot;
      previewAnchor = effective.anchor;
    } else if (weekStart) {
      // Pratinjau minggu tertentu memakai roster yang sama dengan generate.
      const effective = await this._resolveEffectiveRoster(positionId, getMonday(weekStart));
      rosters = effective.rosters;
      rosterIsSnapshot = effective.isSnapshot;
      previewAnchor = effective.anchor;
    } else {
      const rawRosters = await prisma.positionRoster.findMany({
        where: { positionId },
        orderBy: { orderIndex: 'asc' },
        include: { user: { select: { id: true, fullName: true } } },
      });
      // Dedupe roster berdasarkan userId: jika seorang user terdaftar dua kali
      // (data legacy), rotasi akan menghitung dia dua kali dan hasil dedupe di
      // generateWeek membuat dia HILANG dari salah satu shift. Ambil entri
      // pertama per user agar setiap user hanya dihitung sekali.
      const seen = new Set();
      rosters = rawRosters.filter((r) => {
        if (seen.has(r.userId)) return false;
        seen.add(r.userId);
        return true;
      });
    }

    const jobdesks = await prisma.positionJobdesk.findMany({
      where: { positionId },
      orderBy: [{ orderIndex: 'asc' }, { id: 'asc' }],
    });
    // Pratinjau rotasi: supaya UI bisa menunjukkan siapa di Shift 1/2 minggu itu
    // (roster = URUTAN rotasi, bukan penugasan shift tetap).
    const previewWeekStart = weekStart || monthFirstMonday || new Date();
    const rotationPreview = this.buildRotationPreview(
      { ...position, rotationState },
      rosters,
      previewWeekStart,
      previewAnchor,
    );
    return { ...position, rosters, rosterIsSnapshot, rotationState, jobdesks, rotationPreview };
  }

  // ---------- Jobdesk (rotasi harian) ----------

  // Ganti seluruh daftar jobdesk sebuah posisi.
  // names: array berurutan berisi string ATAU objek { name, isHeavy }.
  async setJobdesks(positionId, names) {
    await this.getPosition(positionId);
    if (!Array.isArray(names)) {
      throw new AppError('Daftar jobdesk tidak valid', 400, 'VALIDATION_ERROR');
    }
    // Normalisasi ke { name, isHeavy } dan buang duplikat nama.
    const seen = new Set();
    const clean = [];
    for (const n of names) {
      const name = String(typeof n === 'object' && n !== null ? n.name : n).trim();
      const isHeavy = !!(typeof n === 'object' && n !== null && n.isHeavy);
      if (!name || seen.has(name)) continue;
      seen.add(name);
      clean.push({ name, isHeavy });
    }
    await prisma.positionJobdesk.deleteMany({ where: { positionId } });
    if (clean.length) {
      await prisma.positionJobdesk.createMany({
        data: clean.map((j, i) => ({ positionId, name: j.name, isHeavy: j.isHeavy, orderIndex: i })),
      });
    }
    return prisma.positionJobdesk.findMany({
      where: { positionId },
      orderBy: [{ orderIndex: 'asc' }, { id: 'asc' }],
    });
  }

  async listJobdesks(positionId) {
    return prisma.positionJobdesk.findMany({
      where: { positionId },
      orderBy: [{ orderIndex: 'asc' }, { id: 'asc' }],
    });
  }

  /**
   * Validasi kapasitas shift: harus angka bulat minimal 1, karena kapasitas
   * 0/negatif berarti tidak ada seorang pun yang bisa ditempatkan di shift itu.
   *
   * DILEWATI untuk posisi mode "jadwalkan semua yang tidak libur": pada mode itu
   * jumlah orang per shift dihitung dari jumlah roster, bukan dari kolom ini.
   */
  _assertCapacities(shift1Capacity, shift2Capacity, scheduleAllWorking = false) {
    if (scheduleAllWorking) return;
    const fields = [];
    if (shift1Capacity !== undefined && shift1Capacity !== null) fields.push(['Kapasitas Shift 1', shift1Capacity]);
    if (shift2Capacity !== undefined && shift2Capacity !== null) fields.push(['Kapasitas Shift 2', shift2Capacity]);
    for (const [label, value] of fields) {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1) {
        throw new AppError(`${label} harus angka bulat minimal 1`, 400, 'VALIDATION_ERROR');
      }
    }
  }

  /**
   * Menerjemahkan opsi perubahan posisi menjadi data Prisma, sekaligus
   * mengosongkan `shift1Capacity`/`shift2Capacity` saat posisi masuk mode
   * "jadwalkan semua yang tidak libur". Pada mode itu jumlah orang per shift
   * ditentukan JUMLAH ROSTER (lihat _shiftSplit), jadi angka kapasitas hanya
   * menyesatkan admin. Diubah ke 0 = "diikuti jumlah staff"; kolomnya tetap
   * NOT NULL sehingga tidak bisa diisi null.
   */
  _positionWriteData({ name, shift1Capacity, shift2Capacity, isActive, scheduleAllWorking }, current = {}) {
    const data = {};
    if (name !== undefined) data.name = name;
    if (shift1Capacity !== undefined) data.shift1Capacity = shift1Capacity;
    if (shift2Capacity !== undefined) data.shift2Capacity = shift2Capacity;
    if (isActive !== undefined) data.isActive = isActive;
    if (scheduleAllWorking !== undefined) data.scheduleAllWorking = scheduleAllWorking;

    const flexible = data.scheduleAllWorking !== undefined
      ? data.scheduleAllWorking
      : current.scheduleAllWorking;
    if (flexible) {
      data.shift1Capacity = 0;
      data.shift2Capacity = 0;
    }
    return data;
  }

  async createPosition({ name, shift1Capacity, shift2Capacity, scheduleAllWorking }) {
    if (!name) {
      throw new AppError('Nama posisi wajib diisi', 400, 'VALIDATION_ERROR');
    }
    this._assertCapacities(shift1Capacity, shift2Capacity, scheduleAllWorking ?? false);
    const existing = await prisma.position.findUnique({ where: { name } });
    if (existing) {
      throw new AppError(`Posisi "${name}" sudah ada`, 409, 'VALIDATION_ERROR');
    }

    const position = await prisma.position.create({
      data: this._positionWriteData(
        {
          name,
          shift1Capacity: shift1Capacity ?? 2,
          shift2Capacity: shift2Capacity ?? 3,
          scheduleAllWorking: scheduleAllWorking ?? false,
        },
        { scheduleAllWorking: false },
      ),
    });

    await prisma.rotationState.create({
      data: { positionId: position.id, currentStartIndex: 0 },
    });

    return this.getPosition(position.id);
  }

  async deletePosition(positionId) {
    const position = await prisma.position.findUnique({ where: { id: positionId } });
    if (!position) throw new AppError('Posisi tidak ditemukan', 404);
    // Soft delete: set isActive = false
    return prisma.position.update({
      where: { id: positionId },
      data: { isActive: false },
    });
  }

  async updatePosition(positionId, { name, shift1Capacity, shift2Capacity, isActive, scheduleAllWorking }) {
    const position = await prisma.position.findUnique({ where: { id: positionId } });
    if (!position) {
      throw new AppError(`Posisi dengan ID ${positionId} tidak ditemukan`, 404, 'NOT_FOUND');
    }
    const flexible = scheduleAllWorking !== undefined
      ? scheduleAllWorking
      : position.scheduleAllWorking;
    this._assertCapacities(
      shift1Capacity !== undefined ? shift1Capacity : position.shift1Capacity,
      shift2Capacity !== undefined ? shift2Capacity : position.shift2Capacity,
      flexible,
    );

    await prisma.position.update({
      where: { id: positionId },
      data: this._positionWriteData(
        { name, shift1Capacity, shift2Capacity, isActive, scheduleAllWorking },
        position,
      ),
    });
    return this.getPosition(positionId);
  }

  // ---------- Roster ----------

  async setRoster(positionId, entries) {
    await this.getPosition(positionId);

    if (!Array.isArray(entries) || entries.length === 0) {
      throw new AppError('Roster minimal berisi 1 karyawan', 400, 'VALIDATION_ERROR');
    }

    const normalized = entries.map((e, index) => {
      const userId = typeof e === 'number' ? e : e?.userId;
      const shiftNumber = typeof e === 'number' ? 1 : (e?.shiftNumber || 1);
      return { userId, shiftNumber, rosterShift: parseRosterShift(e?.rosterShift), orderIndex: index };
    });

    const userIds = normalized.map((e) => e.userId);
    const users = await prisma.user.findMany({
      where: { id: { in: userIds }, isActive: true },
      select: { id: true },
    });
    const validIds = new Set(users.map((u) => u.id));
    const invalid = userIds.filter((id) => !validIds.has(id));
    if (invalid.length > 0) {
      throw new AppError(`User ID tidak valid/nonaktif: ${invalid.join(', ')}`, 400, 'VALIDATION_ERROR');
    }

    await prisma.$transaction([
      prisma.positionRoster.deleteMany({ where: { positionId } }),
      ...normalized.map((e) =>
        prisma.positionRoster.create({
          data: { positionId, userId: e.userId, orderIndex: e.orderIndex, shiftNumber: e.shiftNumber, rosterShift: e.rosterShift },
        }),
      ),
    ]);

    const existingState = await prisma.rotationState.findFirst({
      where: { positionId },
    });
    // Roster berubah = urutan rotasi berubah, jadi anchor di-reset. Generate
    // berikutnya akan memakai anchor baru (index 0 di minggu yang digenerate).
    // Jadwal yang sudah tertulis TIDAK dihapus di sini; generate ulang minggu
    // tersebut yang akan menyesuaikannya.
    if (existingState) {
      await prisma.rotationState.update({
        where: { id: existingState.id },
        data: {
          currentStartIndex: 0,
          lastGeneratedWeekStart: null,
          anchorWeekStart: null,
          anchorIndex: 0,
        },
      });
    } else {
      await prisma.rotationState.create({
        data: { positionId, currentStartIndex: 0, anchorIndex: 0 },
      });
    }

    return this.getPosition(positionId);
  }

  async insertRosterMember(positionId, userId, orderIndex) {
    const position = await this.getPosition(positionId);

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user || !user.isActive) {
      throw new AppError(`User ID ${userId} tidak valid/nonaktif`, 400, 'VALIDATION_ERROR');
    }

    const existing = await prisma.positionRoster.findUnique({
      where: { positionId_userId: { positionId, userId } },
    });
    if (existing) {
      throw new AppError('User sudah ada di roster posisi ini', 409, 'VALIDATION_ERROR');
    }

    const rosters = position.rosters;
    const total = rosters.length;
    const insertAt = orderIndex === undefined || orderIndex === null
      ? total
      : Math.max(0, Math.min(orderIndex, total));

    await prisma.$transaction(
      async (tx) => {
      for (let i = total - 1; i >= insertAt; i--) {
        await tx.positionRoster.update({
          where: { id: rosters[i].id },
          data: { orderIndex: i + 1 },
        });
      }
      await tx.positionRoster.create({
        data: { positionId, userId, orderIndex: insertAt },
      });
      await tx.rotationState.upsert({
        where: { positionId },
        update: {
          currentStartIndex: 0,
          lastGeneratedWeekStart: null,
          anchorWeekStart: null,
          anchorIndex: 0,
        },
        create: { positionId, currentStartIndex: 0, anchorIndex: 0 },
      });
    });

    return this.getPosition(positionId);
  }

  async removeRosterMember(positionId, userId) {
    const position = await this.getPosition(positionId);

    const target = await prisma.positionRoster.findUnique({
      where: { positionId_userId: { positionId, userId } },
    });
    if (!target) {
      throw new AppError('User tidak ada di roster posisi ini', 404, 'NOT_FOUND');
    }

    const removedIndex = target.orderIndex;

    await prisma.$transaction(async (tx) => {
      await tx.positionRoster.delete({ where: { id: target.id } });

      const subsequent = await tx.positionRoster.findMany({
        where: { positionId, orderIndex: { gt: removedIndex } },
        orderBy: { orderIndex: 'asc' },
      });
      for (const r of subsequent) {
        await tx.positionRoster.update({
          where: { id: r.id },
          data: { orderIndex: r.orderIndex - 1 },
        });
      }

      await tx.rotationState.upsert({
        where: { positionId },
        update: {
          currentStartIndex: 0,
          lastGeneratedWeekStart: null,
          anchorWeekStart: null,
          anchorIndex: 0,
        },
        create: { positionId, currentStartIndex: 0, anchorIndex: 0 },
      });
    });

    return this.getPosition(positionId);
  }

  /**
   * GET roster snapshot untuk satu posisi + bulan ('YYYY-MM').
   * Return null bila belum ada snapshot (frontend akan menampilkan salinan
   * roster live sebagai draft).
   */
  async getRosterMonth(positionId, monthISO) {
    if (!/^\d{4}-\d{2}$/.test(monthISO || '')) {
      throw new AppError('Format bulan harus YYYY-MM', 400, 'VALIDATION_ERROR');
    }
    await this.getPosition(positionId);
    const rows = await this._rosterSnapshot(positionId, monthISO);
    return {
      month: monthISO,
      isSnapshot: !!rows,
      roster: rows || [],
    };
  }

  /**
   * PUT roster snapshot untuk satu posisi + bulan ('YYYY-MM').
   * HANYA menulis position_roster_months — tidak menyentuh PositionRoster,
   * RotationState, WeeklySchedule, UserSchedule, maupun attendance.
   * Semua anggota harus user aktif.
   */
  async saveRosterMonth(positionId, monthISO, entries) {
    if (!/^\d{4}-\d{2}$/.test(monthISO || '')) {
      throw new AppError('Format bulan harus YYYY-MM', 400, 'VALIDATION_ERROR');
    }
    await this.getPosition(positionId);

    if (!Array.isArray(entries) || entries.length === 0) {
      throw new AppError('Roster minimal berisi 1 karyawan', 400, 'VALIDATION_ERROR');
    }

    const normalized = entries.map((e, index) => {
      const userId = typeof e === 'number' ? e : e?.userId;
      const shiftNumber = typeof e === 'number' ? 1 : (e?.shiftNumber || 1);
      return { userId, shiftNumber, rosterShift: parseRosterShift(e?.rosterShift), orderIndex: index };
    });

    // Dedupe userId (entri duplikat legacy/jagoan) supaya tidak melanggar
    // unique (positionId, month, userId) saat create; orderIndex dirapikan ulang.
    const seenU = new Set();
    const deduped = normalized.filter((e) => {
      if (seenU.has(e.userId)) return false;
      seenU.add(e.userId);
      return true;
    });
    deduped.forEach((e, i) => { e.orderIndex = i; });

    const userIds = deduped.map((e) => e.userId);
    const users = await prisma.user.findMany({
      where: { id: { in: userIds }, isActive: true },
      select: { id: true },
    });
    const validIds = new Set(users.map((u) => u.id));
    const invalid = userIds.filter((id) => !validIds.has(id));
    if (invalid.length > 0) {
      throw new AppError(`User ID tidak valid/nonaktif: ${invalid.join(', ')}`, 400, 'VALIDATION_ERROR');
    }

    await prisma.$transaction([
      prisma.positionRosterMonth.deleteMany({ where: { positionId, month: monthISO } }),
      ...deduped.map((e) =>
        prisma.positionRosterMonth.create({
          data: {
            positionId,
            month: monthISO,
            userId: e.userId,
            orderIndex: e.orderIndex,
            shiftNumber: e.shiftNumber,
            rosterShift: e.rosterShift,
          },
        }),
      ),
    ]);

    return this.getRosterMonth(positionId, monthISO);
  }

  /**
   * DELETE roster snapshot satu posisi + bulan ('YYYY-MM').
   * Kembali ke perilaku lama: generate bulan itu memakai roster live.
   */
  async deleteRosterMonth(positionId, monthISO) {
    if (!/^\d{4}-\d{2}$/.test(monthISO || '')) {
      throw new AppError('Format bulan harus YYYY-MM', 400, 'VALIDATION_ERROR');
    }
    await this.getPosition(positionId);
    await prisma.positionRosterMonth.deleteMany({ where: { positionId, month: monthISO } });
    return { positionId, month: monthISO, deleted: true };
  }

  // ---------- Schedule Generation ----------

  /**
   * Pembagian Shift 1 / Shift 2 untuk satu minggu — SATU sumber kebenaran,
   * dipakai generateWeek, buildRotationPreview, dan laporan kekurangan staff.
   *
   * Posisi mode "jadwalkan semua yang tidak libur" (Dapur/Kitchen) memakai
   * formasi FLEKSIBEL: jumlah orang per shift mengikuti JUMLAH ANGGOTA ROSTER,
   * bukan angka kapasitas yang diisi admin.
   *
   *   Shift 1 = ceil(n / 2)      Shift 2 = sisanya
   *     2 staff -> 1/1
   *     3 staff -> 2/1
   *     4 staff -> 2/2
   *     5 staff -> 3/2
   *     6 staff -> 3/3
   *
   * Langkah rotasi = jumlah orang di Shift 1, sehingga pergantiannya:
   *   n GENAP -> tukar penuh tiap Senin, tidak ada yang bertahan
   *              n=4 (2/2): {A,B} -> {C,D} -> {A,B} -> ...
   *   n GANJIL -> tepat 1 orang bertahan, sisanya bertukar
   *              n=5 (3/2): {A,B,C} -> {D,E,A} -> {B,C,D} -> {E,A,B} -> ...
   *
   * Posisi biasa (mis. Bar) memakai kapasitas yang diatur admin.
   */
  _shiftSplit(position, total) {
    if (!total) return { s1Count: 0, s2Count: 0, step: 1 };

    if (position.scheduleAllWorking) {
      const s1Count = Math.ceil(total / 2);
      return { s1Count, s2Count: total - s1Count, step: s1Count };
    }

    const capacity = Math.max(1, Number(position.shift1Capacity) || 1);
    const s1Count = Math.max(1, Math.min(capacity, total));
    return { s1Count, s2Count: total - s1Count, step: capacity };
  }

  /**
   * Titik acuan rotasi: (anchorWeekStart, anchorIndex) = minggu anchor memakai
   * startIndex sebesar anchorIndex. Minggu lain dihitung dari JARAK MINGGU-nya,
   * bukan dari berapa kali tombol Generate ditekan:
   *
   *   idx(monday) = (anchorIndex + jarakMinggu(anchor, monday) * step) % totalRoster
   *
   * Konsekuensi yang diinginkan: generate ulang minggu/bulan yang sama
   * menghasilkan jadwal IDENTIK (idempoten), dan generate satu bulan tidak
   * menggeser minggu yang sudah benar di bulan sebelahnya.
   *
   * Bila anchor belum tersimpan (posisi baru, atau roster baru diubah yang
   * me-reset anchor), anchor diambil dari state lama agar jadwal yang SUDAH
   * tergenerate tidak berubah: state lama menyimpan
   * `currentStartIndex` = index untuk minggu BERIKUTNYA, sehingga index minggu
   * `lastGeneratedWeekStart` = currentStartIndex - step.
   */
  _resolveAnchor(position, monday, rosterLength, step) {
    const state = position.rotationState || {};
    if (state.anchorWeekStart) {
      return {
        anchorWeekStart: getMonday(state.anchorWeekStart),
        anchorIndex: mod(Number(state.anchorIndex) || 0, rosterLength || 1),
      };
    }
    if (state.lastGeneratedWeekStart) {
      return {
        anchorWeekStart: getMonday(state.lastGeneratedWeekStart),
        anchorIndex: mod((Number(state.currentStartIndex) || 0) - step, rosterLength || 1),
      };
    }
    return {
      anchorWeekStart: getMonday(monday),
      anchorIndex: mod(Number(state.currentStartIndex) || 0, rosterLength || 1),
    };
  }

  /** Index rotasi untuk sebuah minggu, dihitung dari anchor (deterministik). */
  _indexFromAnchor(anchor, monday, rosterLength, step) {
    return mod(
      anchor.anchorIndex + weeksBetween(anchor.anchorWeekStart, monday) * step,
      rosterLength || 1,
    );
  }

  /** Titik acuan rotasi antrian untuk roster ini (lihat _resolveAnchor). */
  _resolveRosterAnchor(position, rosters, monday) {
    const total = rosters.filter((r) => r.rosterShift !== PART_TIME_SHIFT).length;
    return this._resolveAnchor(position, monday, total, this._shiftSplit(position, total).step);
  }

  /**
   * Siapa di Shift 1 / 2 / 3 pada satu minggu — SATU perhitungan untuk
   * generateWeek, laporan kekurangan, dan pratinjau, supaya tidak pernah berbeda.
   *
   * - rosterShift 3 (part time): selalu Shift 3, tidak ikut rolling.
   * - rosterShift 1/2 (rolling): Senin pertama bulan itu di shift tersebut, lalu
   *   bertukar tiap Senin. Tiap bulan mulai lagi dari pilihan admin. Anggota
   *   yang belum punya pilihan ditaruh di shift yang orangnya lebih sedikit.
   * - Tidak ada satu pun pilihan 1/2: rotasi antrian lama.
   */
  _planShifts(position, rosters, monday, anchor = null) {
    const resolvedAnchor = anchor || this._resolveRosterAnchor(position, rosters, monday);
    const shift3Members = rosters.filter((r) => r.rosterShift === PART_TIME_SHIFT);
    const regular = rosters.filter((r) => r.rosterShift !== PART_TIME_SHIFT);
    let { step } = this._shiftSplit(position, regular.length);
    let startIndex = 0;
    let shift1Members;
    let shift2Members;

    if (regular.some((r) => r.rosterShift)) {
      const start = new Map(regular.map((r) => [r, r.rosterShift]));
      const countOf = (n) => [...start.values()].filter((v) => v === n).length;
      for (const r of regular) if (!start.get(r)) start.set(r, countOf(1) <= countOf(2) ? 1 : 2);
      // Minggu ke-0, 2, 4 bulan itu = shift awal; minggu ke-1, 3 = bertukar.
      const swapped = Math.floor((getMonday(monday).getUTCDate() - 1) / 7) % 2 === 1;
      shift1Members = regular.filter((r) => (start.get(r) === 1) !== swapped);
      shift2Members = regular.filter((r) => (start.get(r) === 1) === swapped);
    } else {
      const { s1Count } = this._shiftSplit(position, regular.length);
      startIndex = this._indexFromAnchor(resolvedAnchor, monday, regular.length, step);
      const rotated = [...regular.slice(startIndex), ...regular.slice(0, startIndex)];
      shift1Members = rotated.slice(0, s1Count);
      shift2Members = rotated.slice(s1Count);
    }
    return {
      shift1Members, shift2Members, shift3Members, step, startIndex, resolvedAnchor,
      s1Count: shift1Members.length, s2Count: shift2Members.length,
    };
  }

  /**
   * Pratinjau rotasi untuk minggu tertentu — dipakai UI supaya admin melihat
   * siapa di tiap shift MINGGU ITU.
   */
  buildRotationPreview(position, rosters, weekStart, anchor = null) {
    const plan = this._planShifts(position, rosters, weekStart, anchor);
    return {
      weekStart: toISO(getMonday(weekStart)),
      step: plan.step,
      startIndex: plan.startIndex,
      rosterCount: rosters.length,
      shift1Count: plan.s1Count,
      shift2Count: plan.s2Count,
      shift1UserIds: plan.shift1Members.map((r) => r.userId),
      shift2UserIds: plan.shift2Members.map((r) => r.userId),
      shift3UserIds: plan.shift3Members.map((r) => r.userId),
    };
  }

  async generateWeek(positionId, weekStart, options = {}) {
    const position = await this.getPosition(positionId);

    let monday;
    if (weekStart) {
      monday = getMonday(weekStart);
    } else {
      const state = position.rotationState;
      if (state && state.lastGeneratedWeekStart) {
        monday = addDays(getMonday(state.lastGeneratedWeekStart), 7);
      } else {
        monday = getMonday(new Date());
      }
    }

    // Roster efektif mengikuti BULAN dari Senin yang digenerate: bulan yang
    // punya snapshot memakai snapshot (tidak menyentuh roster live maupun
    // RotationState), bulan tanpa snapshot tetap memakai roster live.
    const { rosters: roster, isSnapshot, anchor } =
      await this._resolveEffectiveRoster(positionId, monday);
    if (roster.length === 0) {
      throw new AppError(
        `Roster posisi "${position.name}" masih kosong. Isi roster terlebih dahulu.`,
        400,
        'VALIDATION_ERROR',
      );
    }

    // Cari shift lewat NAMA-nya (toleran: "Shift 1", "Shift 1 (Pagi)"), bukan
    // dengan mencocokkan nama persis — nama shift berbeda antar environment.
    const shiftMap = await loadShiftMapByNumber();
    const shift1 = shiftMap.get(1);
    const shift2 = shiftMap.get(2);

    if (!shift1 || !shift2) {
      throw new AppError('Data Shift 1 dan Shift 2 belum ada di database', 500, 'INTERNAL_ERROR');
    }

    // Rotasi berdasarkan POSISI DI URUTAN ROTASI (orderIndex, circular) dan
    // `rosterShift`, bukan `roster.shiftNumber` yang tersimpan.
    //
    // PENTING: index rotasi dihitung dari TANGGAL minggu itu (`_indexFromAnchor`),
    // bukan disimpan lalu dimajukan tiap kali fungsi ini dipanggil. Karena itu
    // generate ulang untuk minggu yang sama menghasilkan jadwal yang SAMA
    // (idempoten), dan generate satu bulan tidak menukar minggu di bulan lain.
    const { shift1Members, shift2Members, shift3Members, startIndex, resolvedAnchor } =
      this._planShifts(position, roster, monday, anchor);

    let shift3 = shiftMap.get(PART_TIME_SHIFT);
    if (shift3Members.length && !shift3) {
      shift3 = await prisma.shift.create({ data: PART_TIME_SHIFT_DATA });
    }

    const assignments = [
      ...shift1Members.map(({ userId }) => ({ userId, shiftNumber: 1, shiftId: shift1.id })),
      ...shift2Members.map(({ userId }) => ({ userId, shiftNumber: 2, shiftId: shift2.id })),
      ...shift3Members.map(({ userId }) => ({ userId, shiftNumber: PART_TIME_SHIFT, shiftId: shift3.id })),
    ];

    // Dedupe by userId (a user should only be assigned once per week).
    const uniqueAssignments = [];
    const seenUserIds = new Set();
    for (const a of assignments) {
      if (!seenUserIds.has(a.userId)) {
        seenUserIds.add(a.userId);
        uniqueAssignments.push(a);
      }
    }

    const mondayISO = toISO(monday);

    // Build all (userId, date) pairs for the 7-day week in one pass.
    const weekDates = Array.from({ length: 7 }, (_, day) => addDays(monday, day));

    // Penggantian pegawai: satu slot roster bisa dikerjakan dua orang di minggu
    // pergantian. Slot & giliran shift tetap, hanya pemegangnya per tanggal
    // yang berbeda.
    const replacements = await loadReplacements(prisma, [positionId]);
    const assignmentsByDate = new Map(weekDates.map((dateObj) => {
      const dateISO = toISO(dateObj);
      const seen = new Set();
      const day = [];
      for (const a of uniqueAssignments) {
        const userId = ownerOnDate(a.userId, dateISO, replacements);
        if (seen.has(userId)) continue;
        seen.add(userId);
        day.push({ ...a, userId, slotUserId: a.userId });
      }
      return [dateISO, day];
    }));
    const assignmentsOn = (dateObj) => assignmentsByDate.get(toISO(dateObj)) || [];

    const weeklyAssignments = [];
    const slotOwners = new Map(); // slotUserId -> userId[] pemegang minggu ini
    for (const a of [...assignmentsByDate.values()].flat()) {
      if (!slotOwners.has(a.slotUserId)) slotOwners.set(a.slotUserId, []);
      const owners = slotOwners.get(a.slotUserId);
      if (!owners.includes(a.userId)) owners.push(a.userId);
      if (!weeklyAssignments.some((w) => w.userId === a.userId)) weeklyAssignments.push(a);
    }

    await prisma.weeklySchedule.deleteMany({
      where: { positionId, weekStart: monday },
    });

    if (weeklyAssignments.length) {
      await prisma.weeklySchedule.createMany({
        data: weeklyAssignments.map((a) => ({
          positionId,
          weekStart: monday,
          userId: a.userId,
          shiftNumber: a.shiftNumber,
          isGenerated: true,
        })),
      });
    }
    // Semua pemegang slot minggu ini, urut roster (_planShifts membagi habis
    // roster, jadi tidak ada anggota yang tidak kebagian shift).
    const allRosterIds = [...new Set(roster.flatMap((r) => slotOwners.get(r.userId) || []))];

    // Ambil aturan libur dari SEMUA sumber (ManualOffDay "Atur Hari Libur",
    // Leave/cuti APPROVED, OffDayRequest APPROVED, User.offDay mingguan,
    // PublicHoliday) SEBELUM menulis jadwal — agar generate selalu menghormati
    // libur yang sudah diatur admin.
    const offMap = await this.getOffDayUserIds(positionId, weekDates, allRosterIds);
    const isOffOn = (userId, dateObj) => offMap.get(userId)?.has(toISO(dateObj)) === true;

    const pairs = [];
    for (const dateObj of weekDates) {
      for (const a of assignmentsOn(dateObj)) {
        const off = isOffOn(a.userId, dateObj);
        pairs.push({ userId: a.userId, date: dateObj, shiftId: off ? null : a.shiftId, isOffDay: off });
      }
    }

    if (pairs.length) {
      const KITCHEN_NAMES = new Set(['Kitchen', 'Dapur', 'kitchen', 'dapur']);
      const department = KITCHEN_NAMES.has(position.name) ? 'KITCHEN' : 'BAR';

      // Fetch existing manual-override rows for the week to preserve them.
      const existingRows = await prisma.userSchedule.findMany({
        where: {
          OR: pairs.map((p) => ({ userId: p.userId, date: p.date })),
        },
        select: { userId: true, date: true, isManualOverride: true, kitchenStation: true },
      });
      // Staff yang jobdesknya dikunci admin: jadwal TIDAK ditimpa, dan log
      // wajib berisi nilai admin itu (bukan nilai auto), supaya laporan
      // selalu sama dengan jadwal yang benar-benar dipakai staf.
      const overrideSet = new Map(
        existingRows
          .filter((r) => r.isManualOverride)
          .map((r) => [`${r.userId}_${r.date.toISOString()}`, r.kitchenStation]),
      );

      // Hapus baris auto minggu ini: (a) milik anggota roster saat ini, dan
      // (b) baris SISA yang masih berlabel department posisi ini padahal user-nya
      // sudah tidak ada di roster lagi.
      //
      // (b) penting: kalau roster mengecil (mis. Bar dari 6 orang jadi 2 karena
      // Wulan/Juli/Nhelam/Indy pindah ke Dapur), baris lama mereka TIDAK ikut
      // terhapus oleh (a) karena (a) hanya menyentuh user di roster saat ini.
      // Akibatnya kalender menampilkan mereka di kolom Bar dengan shift lama
      // padahal weekly_schedule sudah menempatkan mereka di Dapur.
      //
      // (b) hanya dijalankan bila TIDAK ada posisi aktif lain dengan department
      // sama (mis. Dapur & Kitchen sama-sama KITCHEN); kalau ada, penghapusan
      // selebar department bisa menghapus jadwal posisi lain.
      const otherActiveSameDept = await prisma.position.count({
        where: {
          isActive: true,
          id: { not: positionId },
          name: department === 'KITCHEN'
            ? { in: [...KITCHEN_NAMES] }
            : { notIn: [...KITCHEN_NAMES] },
        },
      });

      await prisma.userSchedule.deleteMany({
        where: {
          isManualOverride: false,
          date: { in: weekDates },
          OR: [
            ...pairs.map((p) => ({ userId: p.userId, date: p.date })),
            ...(otherActiveSameDept === 0 ? [{ temporaryDepartment: department }] : []),
          ],
        },
      });

      // ---- Rotasi jobdesk harian (ANTRIAN TETAP) ----
      // Staff diurutkan menurut `queueIndex` yang TETAP (lihat KitchenJobdeskState).
      // Kehadiran orang lain tidak mengubah urutan ini; paket jobdesk dirotasi
      // per hari, jadi: (1) tidak ada staff yang jobdesknya sama terus,
      // (2) semua jobdesk kebagian bergilir, (3) staff yang off tidak menggeser
      // posisi antrian orang lain secara permanen.
      const jobdeskObjs = position.jobdesks || [];
      const jobdeskList = jobdeskObjs.map((j) => j.name);
      const jobdeskByKey = new Map(); // `${userId}_${dateISO}` -> jobdeskName (bisa "A + B" jika rangkap)
      if (jobdeskList.length) {
        const isKitchenPos = KITCHEN_NAMES.has(position.name);
        const stateMap = isKitchenPos
          ? await this._getOrSeedKitchenStates(positionId, allRosterIds)
          : new Map();
        const rank = new Map(allRosterIds.map((uid, i) => [uid, i]));

        // Jumlah huruf A–D per staff dalam BULAN berjalan — dasar pemerataan di
        // _spreadKitchenPackages. Dimuat dari log setiap bulan berganti, lalu
        // diakumulasi per hari supaya keputusan hari ini melihat hasil hari
        // sebelumnya di periode yang sama (satu minggu tidak perlu tunggu DB).
        let kitchenPeriodKey = null;
        let kitchenCounts = new Map();

        for (const [dayIdx, dateObj] of weekDates.entries()) {
          const dateISO = toISO(dateObj);
          // Staff yang bekerja hari ini (tidak libur).
          const working = assignmentsOn(dateObj)
            .filter((a) => !isOffOn(a.userId, dateObj))
            .map((a) => a.userId);
          if (!working.length) continue;

          // Jobdesk yang dikunci admin (isManualOverride) untuk hari ini.
          // Nilai admin dipakai APA ADANYA — barisnya memang tidak ditimpa —
          // dan hurufnya dianggap sudah terisi supaya paket yang dibagikan ke
          // staff lain tidak membiarkan station kosong. Bug lama: staff
          // terkunci ikut mengambil paket, hasilnya dibuang saat menulis DB,
          // paket itu lenyap → satu huruf kosong, huruf lain dobel
          // (terukur 2026-10-07: 3 staff semuanya huruf D, A/B/C kosong).
          const preassigned = new Map();
          for (const uid of working) {
            const lockedStation = overrideSet.get(`${uid}_${dateObj.toISOString()}`);
            if (lockedStation) preassigned.set(uid, lockedStation);
          }

          if (isKitchenPos) {
            const key = this._kitchenPeriodKey(dateObj);
            if (key !== kitchenPeriodKey) {
              kitchenPeriodKey = key;
              kitchenCounts = await this._kitchenLetterCounts(allRosterIds, dateObj);
              this._shareSlotCounts(kitchenCounts, slotOwners);
            }
          }

          const assign = isKitchenPos
            ? this._assignKitchenByQueue(
                jobdeskList,
                working,
                stateMap,
                rank,
                dayOffsetOfMonth(dateObj),
                kitchenCounts,
                preassigned
              )
            : this.assignKitchenStations(jobdeskList, this._sortKitchenByQueue(working, new Map(), rank), dayIdx);

          if (isKitchenPos) this._applyKitchenDayToCounts(kitchenCounts, assign);

          working.forEach((uid) => {
            const entry = assign.get(uid);
            const jobs = Array.isArray(entry) ? entry : entry?.jobs || [];
            if (jobs.length) jobdeskByKey.set(`${uid}_${dateISO}`, joinJobdesks(jobs));
          });
        }
      }

      // ---- Catat log keputusan jobdesk Kitchen (untuk laporan bulanan) ----
      // rotationVersion = 2 menandai data hasil antrian tetap. Data lama
      // (sebelum migrasi, dari kolom kitchenStation) ber-versi 1, sehingga
      // laporan bisa memisahkan keduanya.
      if (KITCHEN_NAMES.has(position.name) && jobdeskList.length) {
        const logDateFrom = pairs.length
          ? pairs.reduce((min, p) => (p.date < min ? p.date : min), pairs[0].date)
          : null;
        const logDateTo = pairs.length
          ? pairs.reduce((max, p) => (p.date > max ? p.date : max), pairs[0].date)
          : null;

        const logs = [];
        for (const p of pairs) {
          const keyOv = `${p.userId}_${p.date.toISOString()}`;
          const dateISO = toISO(p.date);
          // Manual override: pakai jobdesk hasil admin, bukan hasil rotasi.
          // Nilai null (admin menandai libur) -> tidak dicatat sama sekali.
          const station = overrideSet.has(keyOv)
            ? overrideSet.get(keyOv)
            : jobdeskByKey.get(`${p.userId}_${dateISO}`);
          if (!station) continue;
          logs.push(this._kitchenLogRow(
            p.date,
            p.userId,
            station,
            assignmentsOn(p.date).filter((a) => !isOffOn(a.userId, p.date)).length
          ));
        }

        if (logs.length && logDateFrom && logDateTo) {
          // Hapus dulu log periode ini supaya generateWeek bersifat IDEMPOTEN:
          // menjalankan ulang minggu yang sama menimpa, bukan menggandakan.
          // Log lama (rotationVersion=1, pra-antrian) tidak tersentuh karena
          // tanggalnya di luar rentang yang digenerate.
          await this._writeKitchenJobdeskLogs(logs, { gte: logDateFrom, lte: logDateTo });
        }
      }

      // Recreate all rows for the week, skipping manual overrides (single bulk create).
      const toCreate = pairs
        .filter((p) => !overrideSet.has(`${p.userId}_${p.date.toISOString()}`))
        .map((p) => ({
          userId: p.userId,
          date: p.date,
          shiftId: p.shiftId,
          isOffDay: p.isOffDay,
          kitchenStation: jobdeskByKey.get(`${p.userId}_${toISO(p.date)}`) || null,
          temporaryDepartment: department,
          isManualOverride: false,
        }));

      if (toCreate.length) {
        await prisma.userSchedule.createMany({ data: toCreate });
      }
    }

    // Simpan titik acuan + minggu terakhir yang digenerate.
    //
    // CATATAN SEMANTIK: mulai sekarang `currentStartIndex` berarti index rotasi
    // untuk `lastGeneratedWeekStart` (dulu: index untuk minggu BERIKUTNYA).
    // `anchorWeekStart`/`anchorIndex` adalah acuan tetap sehingga index tiap
    // minggu bisa dihitung ulang dari tanggalnya (lihat _resolveAnchor).
    //
    // PENTING: saat generate memakai roster SNAPSHOT (bulan depan), state global
    // TIDAK ditulis — supaya planning bulan depan tidak menggeser jadwal bulan
    // berjalan.
    if (!isSnapshot) {
      await prisma.rotationState.upsert({
        where: { positionId },
        update: {
          currentStartIndex: startIndex,
          lastGeneratedWeekStart: monday,
          anchorWeekStart: resolvedAnchor.anchorWeekStart,
          anchorIndex: resolvedAnchor.anchorIndex,
        },
        create: {
          positionId,
          currentStartIndex: startIndex,
          lastGeneratedWeekStart: monday,
          anchorWeekStart: resolvedAnchor.anchorWeekStart,
          anchorIndex: resolvedAnchor.anchorIndex,
        },
      });
    }

    if (options.skipGetSchedule) {
      return { positionId, weekStart: mondayISO };
    }
    return this.getSchedule(positionId, mondayISO);
  }

  /**
   * Deteksi peran jobdesk Kitchen dari namanya.
   * Nama di DB bisa "Main Cook", "Support Cook", "Checker / Stock",
   * "Runner / Area", "Helper / Floating", "Plating", dst.
   * @returns {String|null} MAIN | SUPPORT | CHECKER | RUNNER | HELPER | PLATING | DISHWASHER | null
   */
  _kitchenRoleOf(name) {
    const n = String(name || '').toLowerCase();
    // Urutan = prioritas huruf laporan (A→D), BUKAN urutan penemu pertama.
    // Nama rangkap di DB memuat sub-peran di dalamnya, mis.
    // "Checker + Plating + Dishwasher". Kalau /plating/ diuji lebih dulu,
    // jobdesk kolom C terpotret sebagai PLATING — bukan CHECKER — sehingga
    // urutannya jatuh ke slot paling akhir di _spreadKitchenPackages dan
    // nama peran di log tidak sama dengan kolom rekapnya.
    if (/main\s*cook|head\s*cook|kepala/.test(n)) return 'MAIN';
    if (/support|snack/.test(n)) return 'SUPPORT';
    if (/checker|stock|stok/.test(n)) return 'CHECKER';
    if (/runner|area/.test(n)) return 'RUNNER';
    if (/helper|floating/.test(n)) return 'HELPER';
    // Plating & Dishwasher bukan jobdesk mandiri: tugas tambahan yang menempel
    // ke Checker (lihat buildKitchenPackages), jadi tetap dipetakan ke huruf C.
    if (/plating/.test(n)) return 'PLATING';
    if (/dishwash|cuci|sanitation/.test(n)) return 'DISHWASHER';
    return null;
  }

  /** Semua peran dari satu nama; "Main Cook / Support Cook" berisi dua peran. */
  _kitchenRolesOf(name) {
    if (isMainAndSupport(name)) return ['MAIN', 'SUPPORT'];
    const role = this._kitchenRoleOf(name);
    return role ? [role] : [];
  }

  /**
   * Huruf A–D yang dipegang sebuah nilai `kitchen_station` (string gabungan).
   *
   * Dipakai untuk membaca jobdesk yang dikunci admin (manual override) dan
   * baris log lama, yang tidak tersedia sebagai daftar paket. Memakai
   * pemetaan yang sama dengan laporan (group → huruf, dedup per hari).
   *
   * @param {String} station - mis. "Support Cook + Checker / Stock"
   * @returns {String[]} huruf unik, urutan A,B,C,D
   */
  _kitchenLettersOfStation(station) {
    const parts = String(station || '')
      .split(' + ')
      .map((p) => p.trim())
      .filter(Boolean);
    return this._kitchenLettersOfRoleCode(
      parts.flatMap((p) => this._kitchenRolesOf(p)).join('+'),
    );
  }

  /**
   * Aturan Dapur (ditetapkan pemilik, Desember 2026) — lihat KITCHEN_FORMATIONS:
   *   5 staff : Main Cook | Support Cook | Checker+Plating+Dishwasher | Helper | Runner
   *   4 staff : Main Cook | Support Cook | Checker+Plating+Dishwasher | Runner+Helper
   *   3 staff : Main Cook / Support Cook | Checker+Plating+Dishwasher | Runner+Helper
   *   2 staff : Main Cook / Support Cook | Checker+Plating+Dishwasher+Runner+Helper
   *
   * Nama paketnya TETAP, tidak diambil dari daftar jobdesk: daftar itu memuat
   * nama gabungan sekaligus satuannya, sehingga dulu muncul paket seperti
   * "Support + Helper" yang tidak ada di aturan.
   *
   * Dishwasher (cuci alat) BUKAN jobdesk tersendiri di DB — ia tugas tambahan
   * yang selalu menempel ke Checker, sama seperti Plating. Alasan: Checker
   * bebannya paling ringan dan posisinya paling dekat ke Main Cook.
   * Runner+Helper TIDAK menampung cuci alat (harus tampil bersih untuk server).
   *
   * Jobdesk "Plating"/"Dishwasher" (bila ada di DB) selalu menempel ke Checker —
   * Checker tidak pernah dipecah ke dua orang. Jobdesk yang tidak dikenali tetap
   * dapat paket sendiri di akhir supaya jobdesk kustom tidak hilang.
   *
   * @param {String[]} jobdeskList - nama jobdesk posisi (urut orderIndex)
   * @param {Number} nStaff - jumlah staff yang masuk kerja hari itu
   * @returns {String[][]} daftar paket; tiap paket berisi nama jobdesk
   */
  buildKitchenPackages(jobdeskList, nStaff) {
    if (this._isKitchenJobdeskList(jobdeskList)) {
      const formation = KITCHEN_FORMATIONS[Math.max(1, Math.min(5, nStaff))];
      const custom = jobdeskList.flatMap(splitJobdesk).filter((name) => !this._kitchenRoleOf(name));
      const packs = [...formation.map((pack) => [...pack]), ...[...new Set(custom)].map((name) => [name])];
      return this._mergeKitchenPacks(packs, nStaff);
    }

    // Daftar yang tidak memuat kelima peran (posisi lain, atau jobdesk Dapur
    // yang sengaja dikurangi admin): paket disusun dari nama yang ada.
    const plans = {
      1: [['MAIN', 'SUPPORT', 'CHECKER', 'RUNNER', 'HELPER']],
      2: [['MAIN', 'SUPPORT'], ['CHECKER', 'RUNNER', 'HELPER']],
      3: [['MAIN'], ['SUPPORT', 'CHECKER'], ['RUNNER', 'HELPER']],
      4: [['MAIN'], ['SUPPORT'], ['CHECKER'], ['RUNNER', 'HELPER']],
      5: [['MAIN'], ['SUPPORT'], ['CHECKER'], ['RUNNER'], ['HELPER']],
    };

    const byRole = { MAIN: [], SUPPORT: [], CHECKER: [], RUNNER: [], HELPER: [] };
    const extras = [];
    for (const name of jobdeskList) {
      const role = this._kitchenRoleOf(name);
      if (role === 'PLATING' || role === 'DISHWASHER') byRole.CHECKER.push(name);
      else if (role) byRole[role].push(name);
      else extras.push(name);
    }

    // Lebih dari 5 staff → pakai formasi 5 orang, sisanya ikut paket paling ringan.
    const plan = plans[Math.max(1, Math.min(5, nStaff))];

    const packs = plan
      .map((roles) => roles.flatMap((r) => byRole[r]))
      .filter((pack) => pack.length > 0);

    // Jobdesk tak dikenal → paket sendiri (dianggap tugas ringan, ditaruh di akhir)
    extras.forEach((name) => packs.push([name]));

    return this._mergeKitchenPacks(packs, nStaff);
  }

  /** Paket lebih banyak dari staff → gabung dari belakang supaya tidak ada yang kosong. */
  _mergeKitchenPacks(packs, nStaff) {
    const merged = [...packs];
    while (merged.length > nStaff && merged.length > 1) {
      const last = merged.pop();
      merged[merged.length - 1] = merged[merged.length - 1].concat(last);
    }
    return merged;
  }

  /** Daftar jobdesk Dapur lengkap: kelima peran ada, ditulis satuan maupun gabungan. */
  _isKitchenJobdeskList(jobdeskList) {
    const roles = new Set((jobdeskList || []).flatMap(splitJobdesk).flatMap((name) => this._kitchenRolesOf(name)));
    return ['MAIN', 'SUPPORT', 'CHECKER', 'RUNNER', 'HELPER'].every((role) => roles.has(role));
  }

  /**
   * Jobdesk yang belum dipegang bila satu orang menyusul masuk (pegawai backup).
   *
   * @param {String[]} jobdeskList
   * @param {String[]} heldStations - jobdesk pegawai lain yang masuk hari itu
   * @returns {String|null|undefined} null = semua sudah terisi,
   *   undefined = daftar ini bukan daftar Dapur lengkap
   */
  kitchenGapJobdesk(jobdeskList, heldStations) {
    if (!this._isKitchenJobdeskList(jobdeskList)) return undefined;
    if (!this.kitchenStationGapOfDay(heldStations.map((kitchenStation) => ({ kitchenStation }))).length) return null;
    const held = new Map(heldStations.map((station, i) => [`held${i}`, station]));
    const assign = this._assignKitchenByQueue(jobdeskList, ['backup'], new Map(), new Map(), 0, new Map(), held);
    return joinJobdesks(assign.get('backup')?.jobs);
  }

  /**
   * Tugaskan paket jobdesk ke staff yang bekerja hari itu, berputar tiap hari
   * (offset dayIdx) supaya tidak ada yang pegang jobdesk sama terus.
   *
   * @param {String[]} jobdeskList
   * @param {Number[]} working - userId staff yang masuk, sudah urut roster
   * @param {Number} dayIdx - offset rotasi harian
   * @returns {Map<Number, String[]>} userId -> daftar nama jobdesk
   */
  assignKitchenStations(jobdeskList, working, dayIdx) {
    const assign = new Map();
    const nStaff = working.length;
    working.forEach((uid) => assign.set(uid, []));
    if (!nStaff || !jobdeskList.length) return assign;

    const packs = this.buildKitchenPackages(jobdeskList, nStaff);
    if (!packs.length) return assign;

    const addTo = (uid, names) => {
      names.forEach((name) => {
        if (!assign.get(uid).includes(name)) assign.get(uid).push(name);
      });
    };

    packs.forEach((pack, k) => {
      addTo(working[(dayIdx + k) % nStaff], pack);
    });

    // Staff lebih banyak dari paket → ikut paket paling ringan (Helper/Floating)
    if (nStaff > packs.length) {
      const lightest = packs[packs.length - 1];
      for (let k = packs.length; k < nStaff; k++) {
        addTo(working[(dayIdx + k) % nStaff], lightest);
      }
    }

    return assign;
  }

  /**
   * Distribusi ulang Jobdesk Kitchen untuk tanggal-tanggal yang ditentukan
   * Memastikan SEMUA staff yang MASUK KERJA (isOffDay === false) mendapat jobdesk adil.
   */
  async distributeKitchenJobdesksForDates(dateObjs) {
    if (!Array.isArray(dateObjs) || !dateObjs.length) return;

    try {
      // Ambil roster beserta order_index agar urutan konsisten dengan generateWeek
      const positions = await prisma.position.findMany({
        where: {
          OR: [{ name: 'Kitchen' }, { name: 'Dapur' }],
          isActive: true,
        },
        include: {
          jobdesks: { orderBy: { orderIndex: 'asc' } },
          rosters: { select: { userId: true, orderIndex: true }, orderBy: { orderIndex: 'asc' } },
        },
      });

      if (!positions.length) return;

      for (const position of positions) {
        const jobdeskObjs = position.jobdesks || [];
        if (!jobdeskObjs.length) continue;
        const jobdeskList = jobdeskObjs.map((j) => j.name);

        // Map userId -> order_index roster (untuk sort konsisten)
        const rosterOrder = new Map(position.rosters.map((r) => [r.userId, r.orderIndex]));
        const rosterUserIds = position.rosters.map((r) => r.userId);

        // Antrian tetap Kitchen (queueIndex) — sama seperti yang dipakai generateWeek.
        const stateMap = await this._getOrSeedKitchenStates(position.id, rosterUserIds);
        const replacements = await loadReplacements(prisma, [position.id]);
        // Jumlah huruf A–D per BULAN (periode pemerataan) — dasar pemerataan,
        // sama dengan generateWeek. Dimuat ulang setiap bulan berganti.
        let kitchenPeriodKey = null;
        let kitchenCounts = new Map();

        for (const rawDate of dateObjs) {
          const dateObj = new Date(rawDate);
          if (isNaN(dateObj.getTime())) continue;
          dateObj.setUTCHours(0, 0, 0, 0);

          // Pemegang slot pada tanggal ini (penggantian pegawai).
          const dayUserIds = [...new Set(
            rosterUserIds.map((uid) => ownerOnDate(uid, toISO(dateObj), replacements)),
          )];

          const periodKey = this._kitchenPeriodKey(dateObj);
          if (periodKey !== kitchenPeriodKey) {
            kitchenPeriodKey = periodKey;
            const slotOwners = new Map(rosterUserIds.map((uid) => [uid, [uid]]));
            const [y, m] = periodKey.split('-').map(Number);
            const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
            for (let day = 1; replacements.length && day <= lastDay; day++) {
              const iso = `${periodKey}-${String(day).padStart(2, '0')}`;
              for (const [uid, owners] of slotOwners) {
                const owner = ownerOnDate(uid, iso, replacements);
                if (!owners.includes(owner)) owners.push(owner);
              }
            }
            kitchenCounts = await this._kitchenLetterCounts(
              [...new Set([...slotOwners.values()].flat())],
              dateObj,
            );
            this._shareSlotCounts(kitchenCounts, slotOwners);
          }

          const userSchedules = await prisma.userSchedule.findMany({
            where: {
              date: dateObj,
              OR: [
                { userId: { in: dayUserIds } },
                { temporaryDepartment: 'KITCHEN' },
              ],
            },
            select: {
              id: true, userId: true, isOffDay: true, isManualOverride: true,
              temporaryDepartment: true, kitchenStation: true,
            },
          });

          // Jangan overwrite manual override
          const manualOverrideIds = new Set(
            userSchedules.filter((s) => s.isManualOverride).map((s) => s.userId)
          );

          // Staff libur hari ini: jobdesk dinolkan. Manual override tidak
          // boleh disentuh (keputusan admin), jadi disaring di sini.
          const off = userSchedules
            .filter((s) => s.isOffDay && !s.isManualOverride)
            .map((s) => s.userId);
          if (off.length) {
            await prisma.userSchedule.updateMany({
              where: { date: dateObj, userId: { in: off }, isManualOverride: false },
              data: { kitchenStation: null },
            });
            // Log hari itu HARUS ikut dihapus. generateWeek tidak mencatat
            // hari libur, jadi meninggalkan baris lamanya = hari hantu di
            // laporan bulanan (staf dihitung pegang huruf padahal sedang libur).
            await prisma.kitchenJobdeskLog.deleteMany({
              where: { date: dateObj, userId: { in: off } },
            });
          }

          // Staff aktif di kitchen hari ini:
          // - tidak libur
          // - tidak manual override (jobdesk sudah dikunci manual)
          // - temporaryDepartment null (masih di kitchen) ATAU 'KITCHEN' (dipindah ke kitchen)
          // Staff roster kitchen yang temporaryDepartment-nya ke dept lain (BAR, dll) SKIP
          const KITCHEN_DEPTS = new Set(['KITCHEN', 'Dapur', null, undefined]);
          const working = userSchedules
            .filter((s) =>
              !s.isOffDay &&
              !manualOverrideIds.has(s.userId) &&
              KITCHEN_DEPTS.has(s.temporaryDepartment)
            )
            .map((s) => s.userId);

          // Jobdesk yang dikunci admin hari ini (isManualOverride, masuk kerja,
          // masih di kitchen): nilai admin dipakai APA ADANYA dan hurufnya
          // dianggap sudah terisi, supaya staf auto mengisi huruf sisanya.
          const preassigned = new Map();
          for (const s of userSchedules) {
            if (
              s.isManualOverride &&
              !s.isOffDay &&
              KITCHEN_DEPTS.has(s.temporaryDepartment) &&
              s.kitchenStation
            ) {
              preassigned.set(s.userId, s.kitchenStation);
            }
          }

          if (!working.length && !preassigned.size) continue;

          // Fase rotasi = hari-dalam-bulan, SAMA seperti generateWeek, supaya
          // kedua jalur menghasilkan jobdesk identik untuk tanggal yang sama
          // dengan komposisi staf & antrian yang sama.
          const assign = this._assignKitchenByQueue(
            jobdeskList,
            working,
            stateMap,
            rosterOrder,
            dayOffsetOfMonth(dateObj),
            kitchenCounts,
            preassigned
          );
          this._applyKitchenDayToCounts(kitchenCounts, assign);

          // Huruf dari jobdesk terkunci ikut dihitung ke jumlah bulan stafnya,
          // supaya pemerataan melihat bahwa staf itu sudah memikul huruf tersebut.
          for (const [uid, station] of preassigned) {
            const jobs = String(station).split(' + ').map((p) => p.trim()).filter(Boolean);
            if (!jobs.length) continue;
            this._applyKitchenDayToCounts(kitchenCounts, new Map([
              [uid, { roleCode: this._kitchenPackagesAssigned(jobs) }],
            ]));
          }

          // Tulis ke DB: jadwal (userSchedule.kitchenStation) DAN log laporan
          // bulanan (kitchenJobdeskLog) WAJIB sinkron. Kalau hanya jadwal yang
          // ditulis, laporan membaca keputusan rotasi yang berbeda dari yang
          // benar-benar dipakai staff — persis selisih yang pernah terlihat di
          // 1-4 Okt 2026 setelah swap/off-day.
          //
          // onDuty = staff masuk kerja hari itu, termasuk yang jobdesknya
          // terkunci manual (generateWeek menghitungnya juga lewat isOffOn).
          const onDuty = userSchedules.filter(
            (s) => !s.isOffDay && KITCHEN_DEPTS.has(s.temporaryDepartment)
          ).length;

          const dayLogs = [];
          for (const uid of working) {
            const entry = assign.get(uid);
            const jobs = Array.isArray(entry) ? entry : entry?.jobs || [];
            const stationStr = joinJobdesks(jobs);
            await prisma.userSchedule.updateMany({
              where: { date: dateObj, userId: uid, isManualOverride: false },
              data: { kitchenStation: stationStr },
            });
            if (stationStr) {
              dayLogs.push(this._kitchenLogRow(dateObj, uid, stationStr, onDuty));
            }
          }

          // Hapus log hari ini HANYA untuk staff yang jobdesknya ditulis ulang
          // di atas, lalu tulis ulang. Staff manual override tidak tersentuh
          // (jobdesknya terkunci manual), dan hari tanpa paket → log dihapus
          // supaya tidak ada baris yatim di laporan.
          await this._writeKitchenJobdeskLogs(dayLogs, dateObj, working);
        }
      }
    } catch (err) {
      console.error('[rotationService] Gagal redistribusi jobdesk kitchen:', err?.message);
    }
  }

  /**
   * Huruf A–D dari daftar NAMA jobdesk sebuah posisi (bukan kitchen_station).
   * Jobdesk yang tidak dikenali diabaikan — dipakai coverage untuk menghitung
   * stasiun yang wajib ada mengikuti jobdesk yang benar-benar tersedia di DB.
   */
  _kitchenLettersOfJobdesks(jobdeskList) {
    const codes = (Array.isArray(jobdeskList) ? jobdeskList : [])
      .map((name) => this._kitchenRoleOf(name))
      .filter(Boolean);
    return this._kitchenLettersOfRoleCode(codes.join('+'));
  }

  /**
   * Huruf yang belum ada pegangnya pada SATU hari (pure, tanpa query DB).
   * Dipisah agar bisa diuji lewat `backend/tests/rotation.test.js`.
   *
   * @param {Array} rows - baris userSchedule hari itu ({ isOffDay, kitchenStation })
   * @param {String[]} requiredLetters - huruf yang wajib ada (default A–D)
   * @returns {String[]} huruf yang tidak dipegang staf non-libur mana pun
   */
  kitchenStationGapOfDay(rows, requiredLetters = KITCHEN_LETTERS) {
    const filled = new Set();
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || row.isOffDay) continue;
      for (const L of this._kitchenLettersOfStation(row.kitchenStation)) filled.add(L);
    }
    return requiredLetters.filter((L) => !filled.has(L));
  }

  /**
   * Cakupan stasiun dapur per tanggal — untuk tanda "stasiun kosong" di jadwal.
   * READ-ONLY, tidak mengubah data.
   *
   * Pool sama dengan generator
   * (`distributeKitchenJobdesksForDates` / `generateWeek`):
   *   - roster posisi Kitchen/Dapur,
   *   - baris temporaryDepartment='KITCHEN',
   *   - baris yang punya nilai kitchen_station.
   *
   * Hari tanpa seorang pun staf dapur masuk kerja DIKELUARKAN — itu hari libur
   * dapur, bukan "stasiun kosong". Huruf wajib mengikuti jobdesk yang ada di DB;
   * kalau posisi dapur tidak punya jobdesk sama sekali, huruf default A–D dipakai
   * supaya kegagalan konfigurasi tetap kelihatan.
   *
   * @param {String} startDate - ISO 'YYYY-MM-DD'
   * @param {String} endDate   - ISO 'YYYY-MM-DD' (inklusif)
   * @returns {Object} { startDate, endDate, positions, required, days:{ date: {...} } }
   */
  async kitchenStationCoverage(startDate, endDate) {
    const startObj = new Date(`${String(startDate).slice(0, 10)}T00:00:00.000Z`);
    const endObj = new Date(`${String(endDate).slice(0, 10)}T23:59:59.999Z`);
    if (isNaN(startObj.getTime()) || isNaN(endObj.getTime()) || startObj > endObj) {
      throw new AppError('Rentang tanggal coverage tidak valid', 400, 'VALIDATION_ERROR');
    }

    // Batas kenalaran (bukan keamanan): tampilan jadwal maksimal satu-dua bulan.
    const spanDays = Math.round((endObj - startObj) / 86400000) + 1;
    if (spanDays > 62) {
      throw new AppError('Rentang coverage maksimal 62 hari', 400, 'VALIDATION_ERROR');
    }

    const positions = await prisma.position.findMany({
      where: { OR: [{ name: 'Kitchen' }, { name: 'Dapur' }], isActive: true },
      include: {
        jobdesks: { orderBy: { orderIndex: 'asc' } },
        rosters: { select: { userId: true } },
      },
    });

    const rosterUserIds = new Set(
      (positions || []).flatMap((p) => (p.rosters || []).map((r) => r.userId)),
    );
    const required = (() => {
      const letters = this._kitchenLettersOfJobdesks(
        (positions || []).flatMap((p) => (p.jobdesks || []).map((j) => j.name)),
      );
      return letters.length ? letters : KITCHEN_LETTERS;
    })();

    const rows = await prisma.userSchedule.findMany({
      where: {
        date: { gte: startObj, lte: endObj },
        OR: [
          { userId: { in: [...rosterUserIds] } },
          { temporaryDepartment: 'KITCHEN' },
          { kitchenStation: { not: null } },
        ],
      },
      select: {
        date: true,
        userId: true,
        isOffDay: true,
        isManualOverride: true,
        temporaryDepartment: true,
        kitchenStation: true,
        user: { select: { fullName: true } },
      },
      orderBy: { date: 'asc' },
    });

    const byDate = new Map();
    for (const row of rows) {
      const key = row.date.toISOString().slice(0, 10);
      if (!byDate.has(key)) byDate.set(key, []);
      byDate.get(key).push(row);
    }

    const days = {};
    for (const [dateKey, list] of byDate) {
      const onDuty = list.filter((row) => !row.isOffDay && row.kitchenStation);
      const staffOnDuty = list.filter((row) => !row.isOffDay);
      if (!staffOnDuty.length) continue; // libur dapur, bukan stasiun kosong
      const missing = this.kitchenStationGapOfDay(list, required);
      const holders = {};
      for (const row of onDuty) {
        for (const L of this._kitchenLettersOfStation(row.kitchenStation)) {
          (holders[L] = holders[L] || []).push({
            userId: row.userId,
            name: row.user?.fullName || `User #${row.userId}`,
            manual: row.isManualOverride,
          });
        }
      }
      days[dateKey] = {
        date: dateKey,
        staffCount: staffOnDuty.length,
        assignedCount: onDuty.length,
        required,
        filled: required.filter((L) => holders[L]),
        missing,
        holders,
        allManual: staffOnDuty.every((row) => row.isManualOverride),
      };
    }

    return {
      startDate: startObj.toISOString().slice(0, 10),
      endDate: endObj.toISOString().slice(0, 10),
      positions: (positions || []).map((p) => p.name),
      required,
      days,
    };
  }

  /**
   * Laporan bulanan jobdesk Kitchen dari KitchenJobdeskLog.
   *
   * Log ditulis SAAT rotasi dijalankan dan TIDAK dihitung ulang saat dibaca,
   * sehingga laporan tetap sah walau formula rotasi berubah di kemudian hari.
   *
   * `rotationVersion` dipisah di laporan:
   *   1 = pra-antrian  (histori lama / hasil rekonstruksi algoritma lama)
   *   2 = antrian tetap (queueIndex)
   *
   * @param {String} month - format YYYY-MM
   * @param {Object} [options]
   * @param {Number} [options.positionId] - batasi ke satu posisi Kitchen
   * @returns {Object} laporan siap kirim
   */
  async getKitchenJobdeskMonthlyReport(month, options = {}) {
    const match = /^(\d{4})-(\d{2})$/.exec(String(month ?? '').trim());
    if (!match) {
      throw new AppError('Format bulan tidak valid. Gunakan YYYY-MM.', 400, 'VALIDATION_ERROR');
    }
    const year = Number(match[1]);
    const mon = Number(match[2]);
    if (mon < 1 || mon > 12) {
      throw new AppError('Bulan harus antara 01 dan 12.', 400, 'VALIDATION_ERROR');
    }

    const KITCHEN_NAMES = ['Kitchen', 'Dapur', 'kitchen', 'dapur'];
    const positions = await prisma.position.findMany({
      where: {
        name: { in: KITCHEN_NAMES },
        ...(options.positionId ? { id: options.positionId } : {}),
      },
      select: { id: true, name: true },
      orderBy: { id: 'asc' },
    });
    const positionIds = positions.map((p) => p.id);

    const from = new Date(Date.UTC(year, mon - 1, 1));
    const to = new Date(Date.UTC(year, mon, 0));
    const daysInMonth = to.getUTCDate();
    const monthDates = Array.from({ length: daysInMonth }, (_, i) => addDays(from, i));

    // positionId diminta tetapi tidak ada posisi Kitchen yang cocok → laporan kosong.
    // Catatan: KitchenJobdeskLog TIDAK menyimpan position_id (kuncinya date+userId),
    // jadi bila ada beberapa posisi Kitchen, log-nya tidak bisa dipecah per posisi —
    // `positionId` hanya memvalidasi bahwa posisi yang diminta memang Kitchen.
    if (options.positionId && !positions.length) {
      return {
        month: `${year}-${String(mon).padStart(2, '0')}`,
        range: { from: toISO(from), to: toISO(to), daysInMonth },
        positions: [],
        summary: {
          totalEntries: 0,
          daysInMonth,
          daysWithData: 0,
          daysWithoutData: daysInMonth,
          distinctStaff: 0,
          byVersion: { 1: { entries: 0, staff: 0, daysWithData: 0 }, 2: { entries: 0, staff: 0, daysWithData: 0 } },
        },
        staff: [],
        daily: monthDates.map((d) => ({ date: toISO(d), hasData: false, workingCount: 0, entryCount: 0, entries: [] })),
      };
    }

    const logs = await prisma.kitchenJobdeskLog.findMany({
      where: { date: { gte: from, lte: to } },
      orderBy: [{ date: 'asc' }, { userId: 'asc' }],
      include: { user: { select: { id: true, fullName: true, username: true, department: true } } },
    });

    const logsByDate = new Map();
    for (const l of logs) {
      const key = toISO(l.date);
      if (!logsByDate.has(key)) logsByDate.set(key, []);
      logsByDate.get(key).push(l);
    }

    // Roster Kitchen → staff yang tetap muncul di laporan walau 0 hari kerja.
    const rosters = positionIds.length
      ? await prisma.positionRoster.findMany({
          where: { positionId: { in: positionIds } },
          orderBy: { orderIndex: 'asc' },
          include: { user: { select: { id: true, fullName: true, username: true, department: true } } },
        })
      : [];

    const ROLE_KEYS = ['MAIN', 'SUPPORT', 'CHECKER', 'RUNNER', 'HELPER', 'PLATING', 'DISHWASHER'];
    const perUser = new Map();
    const ensureUser = (id, info) => {
      if (!perUser.has(id)) {
        perUser.set(id, {
          userId: id,
          fullName: info?.fullName || `User #${id}`,
          username: info?.username || null,
          department: info?.department || null,
          daysWorked: 0,
          byVersion: { 1: 0, 2: 0 },
          roleCounts: ROLE_KEYS.reduce((acc, r) => ({ ...acc, [r]: 0 }), {}),
          jobdeskCounts: {},
          firstDate: null,
          lastDate: null,
        });
      }
      return perUser.get(id);
    };
    for (const r of rosters) ensureUser(r.userId, r.user);

    const daily = [];
    for (const d of monthDates) {
      const dateISO = toISO(d);
      const dayLogs = logsByDate.get(dateISO) || [];
      const entries = [];
      let workingCount = 0;

      for (const l of dayLogs) {
        const u = ensureUser(l.userId, l.user);
        u.daysWorked += 1;
        u.byVersion[l.rotationVersion] = (u.byVersion[l.rotationVersion] || 0) + 1;
        for (const code of String(l.roleCode || '').split('+').filter(Boolean)) {
          u.roleCounts[code] = (u.roleCounts[code] || 0) + 1;
        }
        for (const name of String(l.packagesAssigned || '').split(' + ').filter(Boolean)) {
          u.jobdeskCounts[name] = (u.jobdeskCounts[name] || 0) + 1;
        }
        if (!u.firstDate || dateISO < u.firstDate) u.firstDate = dateISO;
        if (!u.lastDate || dateISO > u.lastDate) u.lastDate = dateISO;
        workingCount = Math.max(workingCount, l.workingCount || 0);

        entries.push({
          userId: l.userId,
          fullName: u.fullName,
          roleCode: l.roleCode,
          packagesAssigned: l.packagesAssigned,
          rotationVersion: l.rotationVersion,
          workingCount: l.workingCount,
        });
      }

      daily.push({
        date: dateISO,
        hasData: dayLogs.length > 0,
        workingCount,
        entryCount: entries.length,
        entries,
      });
    }

    const staff = [...perUser.values()].sort(
      (a, b) => b.daysWorked - a.daysWorked || String(a.fullName).localeCompare(String(b.fullName)),
    );

    const versionSummary = (version) => {
      const rows = logs.filter((l) => l.rotationVersion === version);
      return {
        entries: rows.length,
        staff: new Set(rows.map((l) => l.userId)).size,
        daysWithData: new Set(rows.map((l) => toISO(l.date))).size,
      };
    };

    const daysWithData = daily.filter((x) => x.hasData).length;

    return {
      month: `${year}-${String(mon).padStart(2, '0')}`,
      range: { from: toISO(from), to: toISO(to), daysInMonth },
      positions,
      summary: {
        totalEntries: logs.length,
        daysInMonth,
        daysWithData,
        daysWithoutData: daysInMonth - daysWithData,
        distinctStaff: perUser.size,
        byVersion: { 1: versionSummary(1), 2: versionSummary(2) },
      },
      staff,
      daily,
    };
  }

  async getSchedule(positionId, weekStart) {
    const position = await this.getPosition(positionId);
    const monday = getMonday(weekStart || new Date());
    const mondayISO = toISO(monday);

    const schedules = await prisma.weeklySchedule.findMany({
      where: { positionId, weekStart: monday },
      orderBy: [{ shiftNumber: 'asc' }, { userId: 'asc' }],
    });

    const weekDates = Array.from({ length: 7 }, (_, d) => addDays(monday, d));

    // Sertakan backup user untuk posisi ini meskipun dia tidak ada di
    // weeklySchedule (mis. dari posisi lain / tidak masuk roster minggu ini),
    // supaya jobdesk yang dia cover tetap bisa ditampilkan di Jadwal Lengkap.
    const backupRowsForPos = await prisma.backupAssignment.findMany({
      where: { date: { in: weekDates }, absentPositionId: positionId },
      select: { date: true, absentUserId: true, backupUserId: true },
    });
    const backupUserIds = [...new Set(backupRowsForPos.map((b) => b.backupUserId).filter(Boolean))];

    const userIds = [...new Set([...schedules.map((s) => s.userId), ...backupUserIds])];
    // Ambil SEMUA user (tanpa filter isActive) agar jadwal lama yang masih
    // mereferensikan user nonaktif tetap menampilkan namanya, bukan "User #id".
    const users = userIds.length > 0
      ? await prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, fullName: true, username: true, department: true },
        })
      : [];
    const userMap = new Map(users.map((u) => [u.id, u]));

    // Fetch shifts to map shiftId -> shiftNumber
    const allShifts = await prisma.shift.findMany({ select: { id: true, name: true } });
    allShifts.sort((a, b) => a.id - b.id);
    const shiftIdToNumber = new Map();
    allShifts.forEach((sh, idx) => {
      const match = sh.name?.match(/\d+/);
      const num = match ? parseInt(match[0], 10) : (idx + 1);
      shiftIdToNumber.set(sh.id, num);
    });

    // Ambil penugasan jobdesk harian (UserSchedule.kitchenStation) untuk
    // minggu ini agar frontend bisa menampilkan jobdesk tiap staff per hari.
    const userSchedRows = userIds.length > 0
      ? await prisma.userSchedule.findMany({
          where: { userId: { in: userIds }, date: { in: weekDates } },
          select: { userId: true, date: true, kitchenStation: true, isOffDay: true, isManualOverride: true, shiftId: true, temporaryDepartment: true },
        })
      : [];
    // Map: userId -> { dateISO -> jobdeskName }
    const jobdeskMap = new Map();
    const overrideMap = new Map();
    for (const r of userSchedRows) {
      const iso = toISO(r.date);
      if (!jobdeskMap.has(r.userId)) jobdeskMap.set(r.userId, {});
      jobdeskMap.get(r.userId)[iso] = joinJobdesks(r.kitchenStation);

      if (!overrideMap.has(r.userId)) overrideMap.set(r.userId, {});
      overrideMap.get(r.userId)[iso] = {
        shiftId: r.shiftId,
        shiftNumber: r.shiftId ? (shiftIdToNumber.get(r.shiftId) || null) : null,
        isOffDay: r.isOffDay,
        isManualOverride: r.isManualOverride,
        kitchenStation: joinJobdesks(r.kitchenStation),
        temporaryDepartment: r.temporaryDepartment,
      };
    }

    // Fallback untuk backup user: jika dia tidak punya jobdesk sendiri hari itu
    // (mis. backup dibuat sebelum fitur penempelan jobdesk), pakai jobdesk milik
    // staff yang absen yang dia cover — karena itulah stasiun yang dia kerjakan.
    const backupRows = backupRowsForPos;
    const backupAbsentIds = [...new Set(backupRows.map((b) => b.absentUserId))];
    if (backupAbsentIds.length) {
      const absentSchedRows = await prisma.userSchedule.findMany({
        where: { userId: { in: backupAbsentIds }, date: { in: weekDates } },
        select: { userId: true, date: true, kitchenStation: true },
      });
      const absentJobdesk = new Map(); // `${userId}_${dateISO}` -> jobdeskName
      for (const r of absentSchedRows) {
        absentJobdesk.set(`${r.userId}_${toISO(r.date)}`, r.kitchenStation || null);
      }
      const absentStationsByUser = new Map(); // userId -> [{ iso, station }]
      for (const r of absentSchedRows) {
        if (!r.kitchenStation) continue;
        if (!absentStationsByUser.has(r.userId)) absentStationsByUser.set(r.userId, []);
        absentStationsByUser.get(r.userId).push({ iso: toISO(r.date), station: r.kitchenStation });
      }
      for (const list of absentStationsByUser.values()) {
        list.sort((x, y) => x.iso.localeCompare(y.iso));
      }
      // Infer jobdesk absent user dari hari kerja TERDEKAT di minggu itu —
      // pada hari liburnya kitchenStation null, sama seperti _resolveBackupJobdesk.
      const inferStation = (userId, iso) => {
        const list = absentStationsByUser.get(userId);
        if (!list || !list.length) return null;
        let best = null;
        let bestDiff = Infinity;
        for (const item of list) {
          const diff = Math.abs(new Date(`${item.iso}T00:00:00Z`) - new Date(`${iso}T00:00:00Z`)) / 86400000;
          if (diff < bestDiff) { bestDiff = diff; best = item.station; }
        }
        return best;
      };
      for (const b of backupRows) {
        const iso = toISO(b.date);
        const covered = absentJobdesk.get(`${b.absentUserId}_${iso}`) || inferStation(b.absentUserId, iso);
        if (!covered) continue;
        if (!jobdeskMap.has(b.backupUserId)) jobdeskMap.set(b.backupUserId, {});
        const existing = jobdeskMap.get(b.backupUserId)[iso];
        if (!existing) jobdeskMap.get(b.backupUserId)[iso] = covered;
      }
    }

    // Pastikan backup user (yang mungkin tidak ada di weeklySchedule posisi ini)
    // tetap masuk ke daftar schedules agar frontend menemukan jobdesksByDate-nya
    // untuk merender badge jobdesk pada baris "🔁 Backup".
    const existingUserIds = new Set(schedules.map((s) => s.userId));
    const backupOnlyRows = backupUserIds
      .filter((uid) => !existingUserIds.has(uid))
      .map((uid) => ({ userId: uid, positionId, weekStart: monday, shiftNumber: null, isBackupOnly: true }));
    const allSchedules = [...schedules, ...backupOnlyRows];

    // Ambil swap APPROVED yang melibatkan user di posisi ini pada minggu ini
    const swapRows = userIds.length > 0
      ? await prisma.shiftSwap.findMany({
          where: {
            status: 'APPROVED',
            date: { in: weekDates },
            OR: [
              { requesterId: { in: userIds } },
              { targetUserId: { in: userIds } },
            ],
          },
          include: {
            requester: { select: { id: true, fullName: true } },
            target: { select: { id: true, fullName: true } },
          },
        })
      : [];

    // Build swapsByDate per userId: { 'YYYY-MM-DD': { withUserName } }
    const swapsByDateMap = new Map(); // userId -> { dateISO -> swapInfo }
    for (const swap of swapRows) {
      const dateISO = toISO(swap.date);
      // Requester: tukar dengan target
      if (userIds.includes(swap.requesterId)) {
        if (!swapsByDateMap.has(swap.requesterId)) swapsByDateMap.set(swap.requesterId, {});
        swapsByDateMap.get(swap.requesterId)[dateISO] = {
          withUserId: swap.targetUserId,
          withUserName: swap.target?.fullName || `User #${swap.targetUserId}`,
        };
      }
      // Target: tukar dengan requester
      if (userIds.includes(swap.targetUserId)) {
        if (!swapsByDateMap.has(swap.targetUserId)) swapsByDateMap.set(swap.targetUserId, {});
        swapsByDateMap.get(swap.targetUserId)[dateISO] = {
          withUserId: swap.requesterId,
          withUserName: swap.requester?.fullName || `User #${swap.requesterId}`,
        };
      }
    }

    const replacements = await loadReplacements(prisma, [positionId]);
    const weekISOs = weekDates.map((d) => toISO(d));

    const enriched = allSchedules.map((s) => {
      const u = userMap.get(s.userId) || null;
      return {
        ...s,
        // Tanggal di minggu ini yang bukan milik user (penggantian pegawai).
        inactiveDates: s.isBackupOnly ? [] : inactiveDatesInWeek(s.userId, weekISOs, replacements),
        user: u
          ? { ...u, fullName: u.fullName || u.username || `User ${s.userId}` }
          : { id: s.userId, fullName: `User ${s.userId}`, username: null, department: null },
        // jobdesk per hari: { 'YYYY-MM-DD': 'Main Cook', ... }
        jobdesksByDate: jobdeskMap.get(s.userId) || {},
        // userSchedules detail per hari: { 'YYYY-MM-DD': { shiftId, isOffDay, kitchenStation, temporaryDepartment } }
        userSchedulesByDate: overrideMap.get(s.userId) || {},
        // swap per hari: { 'YYYY-MM-DD': { withUserName, originalShiftNumber, swappedShiftNumber } }
        swapsByDate: swapsByDateMap.get(s.userId) || {},
      };
    });

    return {
      position,
      weekStart: mondayISO,
      schedules: enriched,
    };
  }

  async listSchedules(positionId, startWeekStr, endWeekStr) {
    const start = startWeekStr ? getMonday(startWeekStr) : getMonday(addDays(new Date(), -28));
    const end = endWeekStr ? getMonday(endWeekStr) : getMonday(addDays(new Date(), 42));

    const schedules = await prisma.weeklySchedule.findMany({
      where: {
        positionId,
        weekStart: { gte: start, lte: end },
      },
      orderBy: [{ weekStart: 'asc' }, { shiftNumber: 'asc' }, { userId: 'asc' }],
    });

    const userIds = [...new Set(schedules.map((s) => s.userId))];
    const users = userIds.length > 0
      ? await prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, fullName: true, username: true, department: true },
        })
      : [];
    const userMap = new Map(users.map((u) => [u.id, u]));

    return schedules.map((s) => {
      const u = userMap.get(s.userId) || null;
      return {
        ...s,
        user: u
          ? { ...u, fullName: u.fullName || u.username || `User ${s.userId}` }
          : { id: s.userId, fullName: `User ${s.userId}`, username: null, department: null },
        weekStart: toISO(s.weekStart),
      };
    });
  }

  /**
   * Build a per-date schedule for a single employee over a date range.
   * Uses the new rotation scheme (weeklySchedule.shiftNumber) instead of the
   * legacy UserSchedule.shiftId. Off-day is the union of: Leave (APPROVED),
   * OffDayRequest (APPROVED offDate), User.offDay (weekly), PublicHoliday,
   * and ManualOffDay.
   * Returns [{ date, shiftNumber, positionName, isOffDay }] sorted by date.
   */
  async getMySchedule(userId, fromStr, toStr) {
    const from = new Date(`${fromStr}T00:00:00Z`);
    const to = new Date(`${toStr}T00:00:00Z`);

    // Build the list of dates in range
    const dates = [];
    const cursor = new Date(from);
    while (cursor <= to) {
      dates.push(new Date(cursor));
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    const dateISOs = dates.map((d) => toISO(d));

    // Weekly schedules covering the range (weekStart .. weekStart+7)
    // Lower bound: weekStart >= from - 6 days, so a week starting just before
    // `from` that still covers days within the range is not excluded.
    const rangeStart = addDays(from, -6);
    const schedules = await prisma.weeklySchedule.findMany({
      where: {
        userId,
        weekStart: { gte: rangeStart, lte: to },
      },
      include: { position: { select: { id: true, name: true } } },
    });

    // Map date -> schedule entry
    const scheduleByDate = new Map();
    const replacements = schedules.length
      ? await loadReplacements(prisma, [...new Set(schedules.map((s) => s.positionId))])
      : [];
    for (const s of schedules) {
      const ws = new Date(s.weekStart);
      const inactive = inactiveDatesInWeek(
        userId,
        Array.from({ length: 7 }, (_, i) => toISO(addDays(ws, i))),
        replacements.filter((r) => r.positionId === s.positionId),
      );
      for (let i = 0; i < 7; i++) {
        const day = new Date(ws);
        day.setUTCDate(day.getUTCDate() + i);
        const iso = toISO(day);
        if (iso >= fromStr && iso <= toStr && !inactive.includes(iso)) {
          scheduleByDate.set(iso, s);
        }
      }
    }

    // Off-day sources
    const offSet = new Set();
    const mark = (iso) => offSet.add(iso);

    // 1. Leave APPROVED
    const leaves = await prisma.leave.findMany({
      where: { userId, status: 'APPROVED', startDate: { lte: to }, endDate: { gte: from } },
      select: { startDate: true, endDate: true },
    });
    for (const l of leaves) {
      for (const d of dates) {
        const iso = toISO(d);
        if (iso >= toISO(l.startDate) && iso <= toISO(l.endDate)) mark(iso);
      }
    }

    // 2. OffDayRequest APPROVED — swap-aware:
    //    - Swap (targetUserId ada): pemohon LIBUR di workDate (dia ambil libur
    //      target), target LIBUR di offDate (dia ambil libur pemohon).
    //    - SOLO (mode='SOLO'): pemohon memindahkan liburnya sendiri — LIBUR di
    //      workDate, MASUK KERJA di offDate. Tidak ada pihak lain yang terpengaruh.
    //    - Legacy (targetUserId null, mode='PAIR'): pemohon libur di offDate biasa.
    const offRequests = await prisma.offDayRequest.findMany({
      where: {
        status: 'APPROVED',
        OR: [
          { userId, offDate: { gte: from, lte: to } },
          { userId, workDate: { gte: from, lte: to } },
          { targetUserId: userId, offDate: { gte: from, lte: to } },
        ],
      },
      select: { userId: true, targetUserId: true, offDate: true, workDate: true, mode: true },
    });
    for (const r of offRequests) {
      const offISO = toISO(r.offDate);
      const workISO = toISO(r.workDate);
      if (r.mode === 'SOLO') {
        // Pindah libur mandiri: hanya workDate yang menjadi hari libur pemohon.
        if (r.userId === userId && dateISOs.includes(workISO)) mark(workISO);
        continue;
      }
      if (r.targetUserId == null) {
        // Legacy: permintaan libur biasa tanpa swap
        if (dateISOs.includes(offISO)) mark(offISO);
        continue;
      }
      // Swap: pemohon libur di workDate, target libur di offDate
      if (r.userId === userId && dateISOs.includes(workISO)) mark(workISO);
      if (r.targetUserId === userId && dateISOs.includes(offISO)) mark(offISO);
    }

    // 3. User.offDay (libur mingguan tetap)
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { offDay: true },
    });
    for (const d of dates) {
      if (isWeeklyOffDay(user?.offDay, d.getUTCDay())) {
        mark(toISO(d));
      }
    }

    // 4. PublicHoliday
    const holidays = await prisma.publicHoliday.findMany({
      where: { date: { gte: from, lte: to } },
      select: { date: true },
    });
    for (const h of holidays) mark(toISO(h.date));

    // 5. ManualOffDay
    const manualOffDays = await prisma.manualOffDay.findMany({
      where: { userId, date: { gte: from, lte: to } },
      select: { date: true },
    });
    for (const m of manualOffDays) mark(toISO(m.date));

    // 6. Backup assignments — if this user is acting as backup on a date,
    //    override the displayed position with the backup position.
    const backupAssignments = await prisma.backupAssignment.findMany({
      where: {
        backupUserId: userId,
        date: { gte: from, lte: to },
      },
      select: { date: true, absentPositionId: true, shiftNumber: true },
    });

    // Resolve position names for backup assignments
    const backupPositionIds = [...new Set(backupAssignments.map(b => b.absentPositionId))];
    const backupPositions = backupPositionIds.length > 0
      ? await prisma.position.findMany({
          where: { id: { in: backupPositionIds } },
          select: { id: true, name: true },
        })
      : [];
    const backupPosMap = new Map(backupPositions.map(p => [p.id, p.name]));

    // Map date ISO -> backup position info
    const backupByDate = new Map();
    for (const b of backupAssignments) {
      backupByDate.set(toISO(b.date), {
        positionName: backupPosMap.get(b.absentPositionId) || null,
        positionId: b.absentPositionId,
        // Shift yang dibackup = shift masuk backup user hari itu
        shiftNumber: b.shiftNumber || 1,
        fallbackJobdesk: null,
      });
    }

    // Fallback jobdesk untuk backup user: jika UserSchedule tidak punya
    // kitchenStation di tanggal tersebut, ambil jobdesk yang sedang di-cover
    // di posisi backup hari itu (via getSchedule), agar hari backup tidak
    // tampak seperti kosong/tidak ada jadwal.
    const backupFallbackDates = [...backupByDate.keys()];
    if (backupFallbackDates.length > 0) {
      try {
        const fallbackResults = await Promise.all(
          backupFallbackDates.map(async (iso) => {
            const info = backupByDate.get(iso);
            if (!info.positionId) return null;
            const full = await this.getSchedule(info.positionId, iso);
            if (!full || !Array.isArray(full.schedules)) return null;
            const covered = full.schedules
              .map((s) => (s.jobdesksByDate && s.jobdesksByDate[iso]) || null)
              .filter(Boolean);
            return covered.length ? { iso, covered: joinJobdesks(covered) } : null;
          })
        );
        for (const r of fallbackResults) {
          if (r) backupByDate.get(r.iso).fallbackJobdesk = r.covered;
        }
      } catch (err) {
        console.warn('[rotation] Gagal mengambil fallback jobdesk backup:', err?.message);
      }
    }

    // Daily jobdesk (UserSchedule.kitchenStation) for this user in range
    // Also include shiftId to detect swap overrides
    const jobdeskRows = await prisma.userSchedule.findMany({
      where: { userId, date: { gte: from, lte: to } },
      select: { date: true, kitchenStation: true, shiftId: true, isOffDay: true, isManualOverride: true, temporaryDepartment: true },
    });
    const jobdeskByDate = new Map(jobdeskRows.map(r => [toISO(r.date), joinJobdesks(r.kitchenStation)]));
    // Map date -> actual shiftId from UserSchedule (reflects swap overrides)
    const userSchedShiftByDate = new Map(jobdeskRows.map(r => [toISO(r.date), { shiftId: r.shiftId, isOffDay: r.isOffDay, isManualOverride: r.isManualOverride, temporaryDepartment: r.temporaryDepartment || null }]));

    // Jika UserSchedule.isManualOverride=true dan isOffDay=false (mis. KOMPENSASI SAKIT),
    // paksa hapus dari offSet agar hari tersebut tidak dianggap libur meskipun
    // ManualOffDay atau sumber libur lain masih ada di DB.
    for (const [iso, us] of userSchedShiftByDate) {
      if (us.isManualOverride && !us.isOffDay) {
        offSet.delete(iso);
      }
    }

    // Ambil semua shift dari DB untuk mapping shiftId -> shiftNumber (1=Pagi, 2=Siang)
    const allShifts = await prisma.shift.findMany({ select: { id: true, name: true, startTime: true, endTime: true } });
    // Shift di luar pola "Shift <n>" (mis. "Part Time Pagi") ditampilkan apa adanya.
    const customShiftById = new Map(
      allShifts
        .filter((sh) => parseShiftNumber(sh.name) == null)
        .map((sh) => [sh.id, `${sh.name} (${sh.startTime}-${sh.endTime})`]),
    );
    // Shift 1 = shift dengan startTime paling awal, atau nama mengandung "1"/"Pagi"
    // Sort by id ascending: shift id 1 = Pagi (shift 1), id 2 = Siang (shift 2)
    allShifts.sort((a, b) => a.id - b.id);
    const shiftIdToNumber = new Map();
    allShifts.forEach((sh, idx) => {
      const match = sh.name?.match(/\d+/);
      const num = match ? parseInt(match[0], 10) : (idx + 1);
      shiftIdToNumber.set(sh.id, num);
    });

    // 7. ShiftSwap APPROVED yang melibatkan user ini dalam rentang tanggal
    const swapRows = await prisma.shiftSwap.findMany({
      where: {
        status: 'APPROVED',
        date: { gte: from, lte: to },
        OR: [{ requesterId: userId }, { targetUserId: userId }],
      },
      include: {
        requester: { select: { id: true, fullName: true } },
        target: { select: { id: true, fullName: true } },
      },
    });

    // Build swapByDate: dateISO -> { withUserName }
    // shiftNumber diambil dari UserSchedule yang sudah diupdate saat approve
    const swapByDate = new Map();
    for (const swap of swapRows) {
      const iso = toISO(swap.date);
      const withUserName = swap.requesterId === userId
        ? (swap.target?.fullName || `User #${swap.targetUserId}`)
        : (swap.requester?.fullName || `User #${swap.requesterId}`);
      swapByDate.set(iso, { withUserName });
    }

    // Build final list
    return dateISOs.map((iso) => {
      const s = scheduleByDate.get(iso);
      const backup = backupByDate.get(iso);
      const swapInfo = swapByDate.get(iso) || null;
      const originalPositionName = s && s.position ? s.position.name : null;
      const userSched = userSchedShiftByDate.get(iso) || null;

      // Shift aktual: userSched.shiftId (override tukar shift) →
      // weeklySchedule.shiftNumber → backup.shiftNumber. Backup diletakkan
      // TERAKHIR agar jadwal di sisi user MENGIKUTI jadwal backup yang
      // tertampil di halaman Jadwal Lengkap admin (posisi + shift yang
      // dicover), bukan shift lama di UserSchedule.
      let effectiveShift = s ? s.shiftNumber : null;
      if (userSched && userSched.shiftId) {
        const fromUserSched = shiftIdToNumber.get(userSched.shiftId) || null;
        if (fromUserSched) effectiveShift = fromUserSched;
      }
      if (backup) effectiveShift = backup.shiftNumber;

      // Aturan libur yang SAMA dengan Jadwal Lengkap (utils/teamSchedule.js):
      // baris jadwal menandai libur, ATAU ada sumber libur lain dan tidak ada
      // keputusan admin (isManualOverride, sudah dibuang dari offSet di atas)
      // maupun tukar shift yang menyatakan masuk. Hanya melihat baris jadwal
      // membuat libur yang belum tersinkron tampil sebagai hari masuk.
      const isOffDay = !backup
        && (Boolean(userSched?.isOffDay) || (offSet.has(iso) && !swapInfo));

      return {
        date: iso,
        shiftNumber: effectiveShift,
        shiftLabel: backup ? null : (customShiftById.get(userSched?.shiftId) || null),
        positionName: backup ? backup.positionName : originalPositionName,
        positionId: backup ? backup.positionId : (s ? s.positionId : null),
        jobdesk: jobdeskByDate.get(iso) || (backup ? (backup.fallbackJobdesk || null) : null),
        temporaryDepartment: userSched ? userSched.temporaryDepartment : null,
        isOffDay,
        isBackup: !!backup,
        originalPositionName: backup ? originalPositionName : null,
        // Original roster shift, kept for display so staff sees the change
        originalShiftNumber: backup && s ? s.shiftNumber : null,
        // Swap info: null jika tidak ada swap APPROVED di tanggal ini
        swap: swapInfo,
      };
    });
  }

  /**
   * Gather all "off-day" sources for a position's roster over a set of dates.
   * Returns a Map<userId, Set<dateISO>> where the user is considered OFF.
   * Sources: Leave (APPROVED), OffDayRequest (APPROVED offDate), User.offDay (weekly),
   * and PublicHoliday (date).
   */
  async getOffDayUserIds(positionId, dates, presetRosterUserIds = null) {
    let rosterUserIds = presetRosterUserIds;
    if (!rosterUserIds) {
      const roster = await prisma.positionRoster.findMany({
        where: { positionId },
        select: { userId: true },
      });
      rosterUserIds = roster.map((r) => r.userId);
    }
    if (rosterUserIds.length === 0 || dates.length === 0) return new Map();

    const dateISOs = dates.map((d) => toISO(d));
    const minDate = dates[0];
    const maxDate = dates[dates.length - 1];

    const offMap = new Map();
    const mark = (userId, dateISO) => {
      if (!offMap.has(userId)) offMap.set(userId, new Set());
      offMap.get(userId).add(dateISO);
    };

    // 1. Leave (cuti/sakit) APPROVED overlapping date range
    const leaves = await prisma.leave.findMany({
      where: {
        userId: { in: rosterUserIds },
        status: 'APPROVED',
        startDate: { lte: maxDate },
        endDate: { gte: minDate },
      },
      select: { userId: true, startDate: true, endDate: true },
    });
    for (const l of leaves) {
      for (const d of dates) {
        const iso = toISO(d);
        const start = toISO(l.startDate);
        const end = toISO(l.endDate);
        if (iso >= start && iso <= end) mark(l.userId, iso);
      }
    }

    // 2. OffDayRequest APPROVED (arah tukarnya diatur di offDaysOfRequest)
    const offRequests = await prisma.offDayRequest.findMany({
      where: {
        status: 'APPROVED',
        AND: [
          {
            OR: [
              { userId: { in: rosterUserIds } },
              { targetUserId: { in: rosterUserIds } },
            ],
          },
          {
            OR: [
              { offDate: { in: dates } },
              { workDate: { in: dates } },
            ],
          },
        ],
      },
      select: { userId: true, targetUserId: true, offDate: true, workDate: true, mode: true },
    });
    for (const { userId, date } of offRequests.flatMap(offDaysOfRequest)) {
      if (rosterUserIds.includes(userId) && dateISOs.includes(date)) mark(userId, date);
    }

    // 3. User.offDay (libur mingguan tetap)
    const users = await prisma.user.findMany({
      where: { id: { in: rosterUserIds } },
      select: { id: true, offDay: true },
    });
    const userOffDayMap = new Map(users.map((u) => [u.id, u.offDay]));
    for (const d of dates) {
      const dow = d.getUTCDay();
      for (const uid of rosterUserIds) {
        if (isWeeklyOffDay(userOffDayMap.get(uid), dow)) {
          mark(uid, toISO(d));
        }
      }
    }

    // 4. PublicHoliday — everyone off on holiday dates
    const holidays = await prisma.publicHoliday.findMany({
      where: { date: { in: dates } },
      select: { date: true },
    });
    const holidayDates = new Set(holidays.map((h) => toISO(h.date)));
    for (const uid of rosterUserIds) {
      for (const iso of holidayDates) mark(uid, iso);
    }

    // 5. ManualOffDay — admin-assigned off days (THIS IS THE KEY MISSING SOURCE)
    const manualOffDays = await prisma.manualOffDay.findMany({
      where: {
        userId: { in: rosterUserIds },
        date: { gte: minDate, lte: maxDate },
      },
      select: { userId: true, date: true },
    });
    for (const m of manualOffDays) {
      const iso = toISO(m.date);
      if (dateISOs.includes(iso)) mark(m.userId, iso);
    }

    // 6. UserSchedule overrides (manual cell edits take highest priority)
    const scheduleOverrides = await prisma.userSchedule.findMany({
      where: {
        userId: { in: rosterUserIds },
        date: { gte: minDate, lte: maxDate },
      },
      select: { userId: true, date: true, isOffDay: true, isManualOverride: true },
    });
    for (const s of scheduleOverrides) {
      const iso = toISO(s.date);
      if (!dateISOs.includes(iso)) continue;
      if (s.isOffDay) {
        mark(s.userId, iso);
      } else if (s.isManualOverride) {
        offMap.get(s.userId)?.delete(iso);
      }
    }

    return offMap;
  }

  /**
   * Ambil union SEMUA sumber libur (Leave, OffDayRequest, User.offDay,
   * PublicHoliday, ManualOffDay) untuk SEMUA user yang ada di roster posisi
   * manapun, pada rentang tanggal tertentu. Dipakai oleh Jadwal Lengkap agar
   * tampilan konsisten dengan logika generate.
   * Returns: [{ userId, date: 'YYYY-MM-DD' }]
   */
  async getAllOffDayEntries(fromDate, toDate) {
    // Kumpulkan semua userId yang pernah ada di roster posisi manapun
    const rosterEntries = await prisma.positionRoster.findMany({
      select: { userId: true },
      distinct: ['userId'],
    });
    // Pegawai yang sudah digantikan tidak ada lagi di roster, tapi hari liburnya
    // sebelum tanggal penggantian tetap harus tampil.
    const replacements = await loadReplacements(prisma);
    const userIds = [...new Set([
      ...rosterEntries.map((r) => r.userId),
      ...replacements.flatMap((r) => [r.oldUserId, r.newUserId]),
    ])];
    if (userIds.length === 0) return [];

    // Bangun daftar tanggal dalam rentang
    const dates = [];
    const cursor = new Date(fromDate);
    while (cursor <= toDate) {
      dates.push(new Date(cursor));
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    if (dates.length === 0) return [];

    const dateISOs = dates.map((d) => toISO(d));
    const offSet = new Set(); // `${userId}_${dateISO}`
    const mark = (userId, dateISO) => offSet.add(`${userId}_${dateISO}`);

    // 1. Leave (cuti/sakit) APPROVED
    const leaves = await prisma.leave.findMany({
      where: { userId: { in: userIds }, status: 'APPROVED', startDate: { lte: toDate }, endDate: { gte: fromDate } },
      select: { userId: true, startDate: true, endDate: true },
    });
    for (const l of leaves) {
      const start = toISO(l.startDate), end = toISO(l.endDate);
      for (const iso of dateISOs) if (iso >= start && iso <= end) mark(l.userId, iso);
    }

    // 2. OffDayRequest APPROVED (arah tukarnya diatur di offDaysOfRequest)
    const requestRange = { gte: fromDate, lte: toDate };
    const offRequests = await prisma.offDayRequest.findMany({
      where: { status: 'APPROVED', OR: [{ offDate: requestRange }, { workDate: requestRange }] },
      select: { userId: true, targetUserId: true, offDate: true, workDate: true, mode: true },
    });
    for (const { userId, date } of offRequests.flatMap(offDaysOfRequest)) {
      if (userIds.includes(userId) && dateISOs.includes(date)) mark(userId, date);
    }

    // 3. User.offDay (hari libur mingguan)
    const users = await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, offDay: true } });
    const userOffDayMap = new Map(users.map((u) => [u.id, u.offDay]));
    for (const d of dates) {
      const dow = d.getUTCDay();
      for (const uid of userIds) {
        if (isWeeklyOffDay(userOffDayMap.get(uid), dow)) mark(uid, toISO(d));
      }
    }

    // 4. PublicHoliday — semua orang libur
    const holidays = await prisma.publicHoliday.findMany({ where: { date: { gte: fromDate, lte: toDate } }, select: { date: true } });
    const holidayDates = new Set(holidays.map((h) => toISO(h.date)));
    for (const uid of userIds) for (const iso of holidayDates) mark(uid, iso);

    // 5. ManualOffDay
    const manualOffDays = await prisma.manualOffDay.findMany({
      where: { userId: { in: userIds }, date: { gte: fromDate, lte: toDate } },
      select: { userId: true, date: true },
    });
    for (const m of manualOffDays) mark(m.userId, toISO(m.date));

    // 6. UserSchedule overrides (manual cell edits take highest priority)
    const scheduleOverrides = await prisma.userSchedule.findMany({
      where: { userId: { in: userIds }, date: { gte: fromDate, lte: toDate } },
      select: { userId: true, date: true, isOffDay: true, isManualOverride: true },
    });
    for (const s of scheduleOverrides) {
      const iso = toISO(s.date);
      if (s.isOffDay) {
        mark(s.userId, iso);
      } else if (s.isManualOverride) {
        offSet.delete(`${s.userId}_${iso}`);
      }
    }

    return [...offSet].map((key) => {
      const [userId, date] = key.split('_');
      return { userId: parseInt(userId), date };
    });
  }

  /**
   * Semua Senin yang minggunya BERIRISAN dengan bulan `year`-`month` (month
   * 0-based): mulai dari Senin minggu yang memuat tanggal 1, sampai Senin
   * minggu yang memuat hari terakhir.
   *
   * Dipakai `generateMonth` dan `generateWeekWithCheck` supaya keduanya
   * menghitung minggu dengan cara yang sama. Dihitung di UTC — kalau memakai
   * waktu lokal, "Senin" bisa bergeser sehari di zona WITA dan jadwal satu
   * minggu jadi terlewat.
   */
  _mondaysOverlappingMonth(year, month) {
    const mondays = [];
    const lastDayOfMonth = new Date(Date.UTC(year, month + 1, 0)); // hari terakhir bulan
    const cursor = getMonday(new Date(Date.UTC(year, month, 1))); // Senin minggu tgl 1
    while (cursor <= lastDayOfMonth) {
      mondays.push(new Date(cursor));
      cursor.setUTCDate(cursor.getUTCDate() + 7);
    }
    return mondays;
  }

  /**
   * Kekurangan staff untuk SATU minggu (Senin `monday` s/d +6 hari).
   *
   * `onlyMonth` = { year, month } (month 0-based) untuk membatasi tanggal yang
   * dilaporkan ke bulan yang diminta; `null` = laporkan ketujuh hari.
   *
   * Dipisah dari `generateMonth` supaya generate per-minggu (dipakai UI saat
   * request sebulan kehabisan waktu 60s di Vercel) memakai rumus yang PERSIS
   * sama — kalau rumusnya digandakan di dua tempat, cepat atau lambat hasilnya
   * berbeda dan admin melihat "kekurangan staff" yang tidak ada.
   */
  async _collectWeekUnderstaffed(positionId, monday, shift1Capacity, shift2Capacity, onlyMonth = null, rosterUserIds = null) {
    const weekDates = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(monday);
      d.setUTCDate(d.getUTCDate() + i);
      weekDates.push(d);
    }

    // Baca jadwal yang BARU SAJA ditulis, supaya pembagian shift yang
    // dibandingkan adalah pembagian yang benar-benar tersimpan.
    const schedules = await prisma.weeklySchedule.findMany({
      where: { positionId, weekStart: monday },
      orderBy: [{ shiftNumber: 'asc' }, { userId: 'asc' }],
    });

    // Libur dari SEMUA sumber (manual, cuti, tukar libur, libur mingguan,
    // libur nasional) — sumber yang sama dengan yang dipatuhi generateWeek.
    const offMap = await this.getOffDayUserIds(
      positionId,
      weekDates,
      rosterUserIds && [...new Set([...rosterUserIds, ...schedules.map((s) => s.userId)])],
    );
    const replacements = await loadReplacements(prisma, [positionId]);
    const weekISOs = weekDates.map((d) => toISO(d));
    const inactiveMap = new Map(
      schedules.map((s) => [s.userId, inactiveDatesInWeek(s.userId, weekISOs, replacements)]),
    );

    const out = [];
    for (const date of weekDates) {
      const iso = toISO(date);
      // Tanggal di luar bulan yang diminta tetap digenerate, hanya tidak
      // dilaporkan sebagai kekurangan bulan ini.
      if (onlyMonth && (date.getUTCFullYear() !== onlyMonth.year || date.getUTCMonth() !== onlyMonth.month)) {
        continue;
      }
      const offUserIds = new Set();
      for (const [uid, set] of offMap.entries()) {
        if (set.has(iso)) offUserIds.add(uid);
      }

      const onDuty = schedules.filter((s) => !inactiveMap.get(s.userId).includes(iso));
      const shift1Users = onDuty.filter((s) => s.shiftNumber === 1).map((s) => s.userId);
      const shift2Users = onDuty.filter((s) => s.shiftNumber === 2).map((s) => s.userId);

      // Buang yang sedang libur dari tiap shift, lalu hitung sisanya.
      const shift1Active = shift1Users.filter((u) => !offUserIds.has(u));
      const shift2Active = shift2Users.filter((u) => !offUserIds.has(u));

      if (shift1Active.length < shift1Capacity) {
        out.push({
          date: iso,
          shiftNumber: 1,
          needed: shift1Capacity,
          available: shift1Active.length,
          missing: shift1Capacity - shift1Active.length,
          offUsers: shift1Users.filter((u) => offUserIds.has(u)),
        });
      }
      if (shift2Active.length < shift2Capacity) {
        out.push({
          date: iso,
          shiftNumber: 2,
          needed: shift2Capacity,
          available: shift2Active.length,
          missing: shift2Capacity - shift2Active.length,
          offUsers: shift2Users.filter((u) => offUserIds.has(u)),
        });
      }
    }
    return out;
  }

  /**
   * Generate SATU minggu sekaligus melaporkan kekurangan staff minggu itu.
   *
   * KENAPA ADA (dan kenapa UI memakainya, bukan generate-month):
   * `generateMonth` menjalankan `generateWeek` untuk SETIAP minggu yang
   * beririsan dengan bulan (± 5 minggu) secara berurutan, dan tiap
   * `generateWeek` ± 27 query. Ke database remote (Aiven) satu query 70–135 ms,
   * jadi satu bulan ≈ 135 query ≈ 20–35 s; di Vercel function di-kill pada 60 s
   * dan admin menerima 504. Satu minggu jauh di bawah batas itu, sehingga UI
   * memanggil endpoint ini per minggu dan menyatukan hasilnya.
   *
   * `monthISO` opsional ('YYYY-MM'): kalau diisi, kekurangan staff dilaporkan
   * hanya untuk tanggal di bulan itu (perilaku generateMonth), sedangkan
   * jadwalnya tetap digenerate untuk ketujuh hari.
   */
  async generateWeekWithCheck(positionId, weekStart, monthISO = null) {
    if (!weekStart) {
      throw new AppError('weekStart wajib diisi', 400, 'VALIDATION_ERROR');
    }

    let onlyMonth = null;
    if (monthISO) {
      const match = /^(\d{4})-(\d{2})$/.exec(monthISO);
      if (!match) throw new AppError('Format bulan harus YYYY-MM', 400, 'VALIDATION_ERROR');
      onlyMonth = { year: parseInt(match[1], 10), month: parseInt(match[2], 10) - 1 };
    }

    const monday = getMonday(weekStart);

    // Kapasitas dibaca dari roster EFEKTIF bulan minggu ini (snapshot bila
    // ada, roster live bila belum) supaya angka pembandingnya sama dengan yang
    // benar-benar ditulis generateWeek.
    const position = await this.getPosition(positionId);
    const { rosters: effectiveRoster } = await this._resolveEffectiveRoster(positionId, monday);
    const { s1Count: shift1Capacity, s2Count: shift2Capacity } = this._planShifts(
      position,
      effectiveRoster,
      monday,
    );

    await this.generateWeek(positionId, monday, { skipGetSchedule: true });

    const understaffed = await this._collectWeekUnderstaffed(
      positionId,
      monday,
      shift1Capacity,
      shift2Capacity,
      onlyMonth,
      effectiveRoster.map((r) => r.userId),
    );

    return { weekStart: toISO(monday), understaffed };
  }

  /**
   * Generate a full month's schedule by looping the weekly generator for each
   * Monday in the month, continuing the rotation state from the previous week.
   * Afterwards, detect understaffed day/shift caused by off-day sources and
   * flag them (no auto-redistribution).
   */
  async generateMonth(positionId, monthISO) {
    // monthISO: 'YYYY-MM'
    const match = /^(\d{4})-(\d{2})$/.exec(monthISO);
    if (!match) throw new AppError('Format bulan harus YYYY-MM', 400, 'VALIDATION_ERROR');

    const year = parseInt(match[1], 10);
    const month = parseInt(match[2], 10) - 1;

    const mondays = this._mondaysOverlappingMonth(year, month);

    const position = await this.getPosition(positionId);

    const generatedWeeks = [];
    const understaffed = [];

    for (const monday of mondays) {
      // Roster + kapasitas mengikuti BULAN dari Senin ini (snapshot bila ada),
      // sama seperti generateWeek — sehingga week yang minggunya lintas bulan
      // (mis. Senin 29 Des) tetap membandingkan dengan roster bulan yang benar.
      const { rosters: effectiveRoster } = await this._resolveEffectiveRoster(positionId, monday);
      const { s1Count: shift1Capacity, s2Count: shift2Capacity } = this._planShifts(
        position,
        effectiveRoster,
        monday,
      );

      await this.generateWeek(positionId, monday, { skipGetSchedule: true });

      understaffed.push(
        ...(await this._collectWeekUnderstaffed(
          positionId,
          monday,
          shift1Capacity,
          shift2Capacity,
          { year, month },
          effectiveRoster.map((r) => r.userId),
        )),
      );

      generatedWeeks.push(toISO(monday));
    }

    return {
      month: monthISO,
      generatedWeeks,
      understaffed,
    };
  }

  /**
   * Get the full monthly schedule for a position, flattened per date.
   * Reads WeeklySchedule (per week) and expands to Mon–Sat days,
   * then overlays any per-date manual overrides stored in UserSchedule.
   * Returns [{ date, userId, shiftNumber, isOffDay, isManualOverride, user }]
   * sorted by date then shift.
   */
  async getMonthSchedule(positionId, monthISO) {
    const match = /^(\d{4})-(\d{2})$/.exec(monthISO);
    if (!match) throw new AppError('Format bulan harus YYYY-MM', 400, 'VALIDATION_ERROR');
    const year = parseInt(match[1], 10);
    const month = parseInt(match[2], 10) - 1;

    const mondays = [];
    const firstDayOfMonth = new Date(Date.UTC(year, month, 1));
    const lastDayOfMonth = new Date(Date.UTC(year, month + 1, 0));
    let cursor = getMonday(firstDayOfMonth);
    while (cursor <= lastDayOfMonth) {
      mondays.push(new Date(cursor));
      cursor = addDays(cursor, 7);
    }

    const startWeek = mondays[0];
    const endWeek = mondays[mondays.length - 1];
    const position = await prisma.position.findUnique({
      where: { id: positionId },
      include: { rosters: true },
    });
    if (!position) throw new AppError('Posisi tidak ditemukan', 404, 'NOT_FOUND');

    const weekly = await prisma.weeklySchedule.findMany({
      where: {
        positionId,
        weekStart: { gte: startWeek, lte: endWeek },
      },
    });

    // Sertakan pegawai yang terlibat penggantian di bulan ini supaya riwayat
    // pegawai lama tetap tampil walau sudah keluar dari roster.
    const replacements = await loadReplacements(prisma, [positionId]);
    const weeklyUserIds = new Set(weekly.map((w) => w.userId));
    const rosterUserIds = [...new Set([
      ...position.rosters.map((r) => r.userId),
      ...replacements.flatMap((r) => [r.oldUserId, r.newUserId]).filter((id) => weeklyUserIds.has(id)),
    ])];
    const users = rosterUserIds.length
      ? await prisma.user.findMany({
          where: { id: { in: rosterUserIds } },
          select: { id: true, fullName: true, username: true, department: true },
        })
      : [];
    const userMap = new Map(users.map((u) => [u.id, u]));

    const overrides = await prisma.userSchedule.findMany({
      where: {
        userId: { in: rosterUserIds },
        isManualOverride: true,
        date: { gte: firstDayOfMonth, lte: lastDayOfMonth },
      },
    });
    const overrideByUserDate = new Map(
      overrides.map((o) => [`${o.userId}|${toISO(o.date)}`, o]),
    );

    // Peta shiftId -> nomor shift (1, 2, 3, ...) diambil dari NAMA shift,
    // BUKAN dari nilai id-nya. Di produksi id `shifts` tidak berurutan
    // (id=1 "Shift 1", id=3 "Shift 2", id=5 "Shift 3"), sehingga asumsi
    // `shiftId === 1 ? 1 : 2` salah membaca: Shift 2 (id 3) benar hanya
    // kebetulan, dan Shift 3 (id 5) ikut terbaca sebagai "Shift 2".
    const shiftMap = await loadShiftMapByNumber();
    const shiftNumberById = new Map([...shiftMap].map(([num, s]) => [s.id, num]));

    const result = [];
    for (const monday of mondays) {
      for (let i = 0; i < 7; i++) {
        const day = addDays(monday, i);
        const dateISO = toISO(day);
        if (day.getUTCMonth() !== month) continue;

        const weekMap = new Map();
        for (const w of weekly) {
          if (toISO(w.weekStart) === toISO(monday)) {
            weekMap.set(w.userId, w.shiftNumber);
          }
        }

        const weekISOs = Array.from({ length: 7 }, (_, d) => toISO(addDays(monday, d)));
        for (const userId of rosterUserIds) {
          if (inactiveDatesInWeek(userId, weekISOs, replacements).includes(dateISO)) continue;
          const override = overrideByUserDate.get(`${userId}|${dateISO}`);
          let shiftNumber = null;
          let isOffDay = false;
          let isManualOverride = false;

          if (override) {
            isManualOverride = true;
            if (override.isOffDay) {
              isOffDay = true;
              shiftNumber = null;
            } else if (override.shiftId) {
              shiftNumber = shiftNumberById.get(override.shiftId) ?? null;
              isOffDay = false;
            }
          } else if (weekMap.has(userId)) {
            shiftNumber = weekMap.get(userId);
            isOffDay = false;
          }

          result.push({
            date: dateISO,
            userId,
            shiftNumber,
            isOffDay,
            isManualOverride,
            user: userMap.get(userId) || null,
          });
        }
      }
    }

    result.sort((a, b) =>
      a.date === b.date
        ? (a.shiftNumber || 0) - (b.shiftNumber || 0)
        : a.date.localeCompare(b.date),
    );
    return result;
  }

  /**
   * Override (or assign) a single user's shift on a specific date.
   * shiftNumber: 1, 2, or 3 (part time); or null/0 for OFF.
   */
  async setScheduleAssignment(positionId, { date, userId, shiftNumber }) {
    const position = await prisma.position.findUnique({
      where: { id: positionId },
      include: { rosters: true },
    });
    if (!position) throw new AppError('Posisi tidak ditemukan', 404, 'NOT_FOUND');
    if (!position.rosters.some((r) => r.userId === userId)) {
      throw new AppError('User tidak ada di roster posisi ini', 400, 'VALIDATION_ERROR');
    }

    const dateObj = toDateOnly(date);
    const dateISO = toISO(dateObj);

    const isOff = !shiftNumber || shiftNumber === 0;

    // PENTING: `shiftNumber` (1 atau 2) BUKAN primary key tabel `shifts`.
    // Di produksi id-nya TIDAK berurutan: id=1 "Shift 1", id=3 "Shift 2",
    // id=5 "Shift 3". Menulis `shiftId: shiftNumber` membuat pilihan "S2"
    // tersimpan sebagai shiftId=2 yang TIDAK ADA di tabel shifts — baris itu
    // lalu kehilangan info jam shift dan tidak cocok dengan hasil generate.
    // Karena itu cari id-nya lewat NAMA, sama seperti generateWeek.
    let shiftId = null;
    if (!isOff) {
      const target = (await loadShiftMapByNumber()).get(shiftNumber);
      if (!target) {
        throw new AppError(`Shift ${shiftNumber} tidak ada di database`, 400, 'VALIDATION_ERROR');
      }
      shiftId = target.id;
    }

    // Nama posisi di DB adalah "Dapur" (bukan "Kitchen") — pakai daftar yang sama
    // dengan generateWeek, kalau tidak staff Dapur akan ditandai temporaryDepartment
    // 'BAR' dan dilewati oleh distribusi jobdesk kitchen.
    const KITCHEN_NAMES = new Set(['Kitchen', 'Dapur', 'kitchen', 'dapur']);
    const department = KITCHEN_NAMES.has(position.name) ? 'KITCHEN' : 'BAR';

    await prisma.userSchedule.upsert({
      where: { userId_date: { userId, date: dateObj } },
      update: {
        shiftId,
        isOffDay: isOff,
        isManualOverride: true,
        temporaryDepartment: department,
      },
      create: {
        userId,
        date: dateObj,
        shiftId,
        isOffDay: isOff,
        isManualOverride: true,
        temporaryDepartment: department,
      },
    });

    return { date: dateISO, userId, shiftNumber: isOff ? null : shiftNumber, isOffDay: isOff };
  }

  /**
   * Remove a manual override for a user on a specific date.
   */
  async removeScheduleAssignment(positionId, { date, userId }) {
    const dateObj = toDateOnly(date);
    const existing = await prisma.userSchedule.findUnique({
      where: { userId_date: { userId, date: dateObj } },
    });
    if (existing && existing.isManualOverride) {
      await prisma.userSchedule.delete({
        where: { userId_date: { userId, date: dateObj } },
      });
    }
    return { date: toISO(dateObj), userId, removed: !!existing?.isManualOverride };
  }

  /**
   * Sinkronkan UserSchedule setelah admin mengubah ManualOffDay.
   * Panel libur hanya menulis ManualOffDay; tanpa sinkronisasi ini baris
   * UserSchedule lama (isOffDay=true) tetap tercoret di jadwal dan memicu
   * backup yang tidak perlu. Method ini hitung ulang status libur dari semua
   * sumber lalu selaraskan UserSchedule + batalkan backup usang.
   *
   * Pemanggil WAJIB menunggu (await): di Vercel function dibekukan begitu respons
   * terkirim, jadi sinkron di latar belakang berhenti di tengah jalan.
   *
   * @param {Array<{userId:number|string, date:Date|string}>} pairs
   * @returns {Promise<{synced:number, failed:number}>}
   */
  async syncSchedulesForUserDates(pairs) {
    if (!Array.isArray(pairs) || pairs.length === 0) return { synced: 0, failed: 0 };

    // Tanggal berbeda diproses bersamaan supaya sebulan selesai jauh di bawah 60
    // detik. Dalam satu tanggal tetap berurutan: mencabut libur seseorang bisa
    // ikut mengubah baris pegawai backup di tanggal yang sama.
    const byDate = new Map();
    for (const p of pairs) {
      const userId = parseInt(p?.userId);
      if (!userId || !p.date) continue;
      const iso = p.date instanceof Date ? toISO(p.date) : String(p.date).slice(0, 10);
      if (!byDate.has(iso)) byDate.set(iso, new Set());
      byDate.get(iso).add(userId);
    }

    // Peta nomorShift -> baris shift diambil dari NAMA ("Shift 1" -> 1), bukan
    // dari urutan posisi di array. Urutan array hanya benar selama id shift
    // kebetulan menaik; begitu ada id yang bolong/berbeda, nomor shift ikut
    // salah petakan. Nama adalah sumber kebenaran yang sama dipakai generateWeek.
    const shiftMap = await loadShiftMapByNumber();
    const shiftIdByNumber = new Map([...shiftMap].map(([num, s]) => [num, s.id]));

    let synced = 0;
    let failed = 0;
    const syncOne = async (uid, iso) => {
      try {
        const dateObj = new Date(`${iso}T00:00:00Z`);

        // ---- Union status libur dari semua sumber (tanpa UserSchedule) ----
        let isOff = false;

        // 1) Leave APPROVED
        const leave = await prisma.leave.findFirst({
          where: { userId: uid, status: 'APPROVED', startDate: { lte: dateObj }, endDate: { gte: dateObj } },
          select: { id: true },
        });
        if (leave) isOff = true;

        // 2) OffDayRequest APPROVED (arah tukarnya diatur di offDaysOfRequest)
        if (!isOff) {
          const reqs = await prisma.offDayRequest.findMany({
            where: {
              status: 'APPROVED',
              OR: [
                { userId: uid, offDate: dateObj },
                { userId: uid, workDate: dateObj },
                { targetUserId: uid, offDate: dateObj },
              ],
            },
            select: { userId: true, targetUserId: true, offDate: true, workDate: true, mode: true },
          });
          isOff = reqs.flatMap(offDaysOfRequest).some((o) => o.userId === uid && o.date === iso);
        }

        // 3) User.offDay mingguan (1-6 valid; 0 = tidak diset, hari kerja)
        if (!isOff) {
          const u = await prisma.user.findUnique({ where: { id: uid }, select: { offDay: true } });
          if (isWeeklyOffDay(u?.offDay, dateObj.getUTCDay())) isOff = true;
        }

        // 4) PublicHoliday
        if (!isOff) {
          const h = await prisma.publicHoliday.findUnique({ where: { date: dateObj } });
          if (h) isOff = true;
        }

        // 5) ManualOffDay (sumber yang baru saja diubah admin)
        if (!isOff) {
          const m = await prisma.manualOffDay.findUnique({
            where: { userId_date: { userId: uid, date: dateObj } },
          });
          if (m) isOff = true;
        }

        const existing = await prisma.userSchedule.findUnique({
          where: { userId_date: { userId: uid, date: dateObj } },
        });

        if (isOff) {
          // Tandai libur + bersihkan shift & jobdesk
          await prisma.userSchedule.upsert({
            where: { userId_date: { userId: uid, date: dateObj } },
            update: { isOffDay: true, shiftId: null, kitchenStation: null, isManualOverride: true },
            create: { userId: uid, date: dateObj, isOffDay: true, isManualOverride: true },
          });
        } else {
          // Tidak libur lagi: selaraskan ke jadwal kerja.
          // Pertahankan isManualOverride jika record sudah di-set manual
          // (mis. kompensasi sakit) agar override tidak tertimpa balik ke false.
          const keepOverride = existing?.isManualOverride === true;
          const data = { isOffDay: false, isManualOverride: keepOverride };
          let station = existing?.kitchenStation || null;
          if (!station && (!existing || existing.isOffDay)) {
            station = await this._inferNearestStation(uid, dateObj);
          }
          if (station) data.kitchenStation = station;
          if (!existing || !existing.shiftId || existing.isOffDay) {
            const ws = await prisma.weeklySchedule.findFirst({
              where: { userId: uid, weekStart: getMonday(dateObj) },
              select: { shiftNumber: true },
            });
            if (ws && shiftIdByNumber.has(ws.shiftNumber)) data.shiftId = shiftIdByNumber.get(ws.shiftNumber);
          }
          await prisma.userSchedule.upsert({
            where: { userId_date: { userId: uid, date: dateObj } },
            update: data,
            create: { userId: uid, date: dateObj, ...data },
          });

          // Batalkan backup usang bila libur user dicabut
          await this._cancelStaleBackup(uid, dateObj);
        }
        synced += 1;
      } catch (err) {
        failed += 1;
        console.warn(`[rotation] Gagal sinkron UserSchedule ${uid} @ ${iso}:`, err?.message);
      }
    };

    const queue = [...byDate];
    const worker = async () => {
      while (queue.length) {
        const [iso, userIds] = queue.shift();
        for (const uid of userIds) await syncOne(uid, iso);
      }
    };
    // 4 pekerja: di bawah batas 5 koneksi database per function.
    await Promise.all(Array.from({ length: 4 }, worker));
    return { synced, failed };
  }

  /**
   * Batalkan BackupAssignment yang sudah tidak relevan karena libur
   * absentUser dicabut: kembalikan jadwal backupUser ke normal.
   */
  async _cancelStaleBackup(absentUserId, dateObj) {
    const ba = await prisma.backupAssignment.findUnique({
      where: { date_absentUserId: { date: dateObj, absentUserId } },
    });
    if (!ba) return;

    try {
      // Kembalikan baris UserSchedule backup user: bersihkan isOffDay override
      // yang dipasang saat backup diset (_removeFromKitchenSchedule).
      await prisma.userSchedule.updateMany({
        where: { userId: ba.backupUserId, date: dateObj, isManualOverride: true },
        data: { isOffDay: false, isManualOverride: false, kitchenStation: null },
      });

      // Pastikan WeeklySchedule backup user minggu itu masih ada (dicabut saat
      // backup ditetapkan via _removeFromKitchenSchedule).
      const roster = await prisma.positionRoster.findFirst({
        where: { userId: ba.backupUserId },
        select: { positionId: true, shiftNumber: true, rosterShift: true },
      });
      if (roster) {
        const monday = getMonday(dateObj);
        const exists = await prisma.weeklySchedule.findUnique({
          where: {
            positionId_weekStart_userId: {
              positionId: roster.positionId,
              weekStart: monday,
              userId: ba.backupUserId,
            },
          },
        }).catch(() => null);
        if (!exists) {
          await prisma.weeklySchedule.create({
            data: {
              positionId: roster.positionId,
              weekStart: monday,
              userId: ba.backupUserId,
              shiftNumber: roster.rosterShift === PART_TIME_SHIFT ? PART_TIME_SHIFT : roster.shiftNumber || 1,
              isGenerated: true,
            },
          }).catch(() => {});
        }
      }

      await prisma.backupAssignment.delete({ where: { id: ba.id } });
      console.log(`[rotation] Backup usang dibatalkan: backupUser=${ba.backupUserId} absentUser=${absentUserId} date=${ba.date}`);
    } catch (err) {
      console.warn('[rotation] Gagal batalkan backup usang:', err?.message);
    }
  }

  /**
   * Infer kitchenStation user dari hari kerja terdekat ±1 minggu.
   * Dipakai saat baris UserSchedule lama kosong (sebelumnya hari libur).
   */
  async _inferNearestStation(userId, dateObj) {
    try {
      const weekStart = getMonday(dateObj);
      const from = addDays(weekStart, -7);
      const to = addDays(weekStart, 13);
      const rows = await prisma.userSchedule.findMany({
        where: { userId, date: { gte: from, lte: to }, isOffDay: false, kitchenStation: { not: null } },
        select: { date: true, kitchenStation: true },
      });
      if (!rows.length) return null;
      rows.sort((a, b) => Math.abs(a.date - dateObj) - Math.abs(b.date - dateObj));
      return rows[0].kitchenStation || null;
    } catch (err) {
      console.warn('[rotation] Gagal infer station:', err?.message);
      return null;
    }
  }
  /**
   * ---- ANTRIAN TETAP (fixed queue) untuk jobdesk Kitchen ----
   *
   * Menggantikan rotasi berbasis "offset hari ke-epoch": pada mode lama, siapa
   * dapat jobdesk apa ditentukan oleh (hariKeEpoch + indeksStaff) % jumlahPaket,
   * sehingga bila komposisi staff berubah (ada yang off/masuk), SEMUA orang
   * bergeser — jobdesk seseorang berubah hanya karena orang lain tidak masuk.
   *
   * Mode baru: setiap staff punya `queueIndex` TETAP yang tidak berubah oleh
   * kehadiran orang lain. Tiap hari, staff yang bekerja diurutkan berdasarkan
   * queueIndex, lalu paket jobdesk dibagikan mengikuti urutan itu. Supaya
   * adil, posisi paket untuk "orang ke-i dalam hari itu" digeser menurut
   * penghitung hari yang HANYA maju saat jumlah staff yang bekerja = jumlah
   * paket penuh (mis. 4). Dengan begitu:
   *   - urutan antar-staff selalu sama (antrian tetap),
   *   - yang jadi "orang pertama" (Main Cook) tetap bergilir dari hari ke hari,
   *   - saat ada yang off, posisi antrian orang lain TIDAK bergeser permanen.
   */

  /** Jumlah paket penuh (mode staff lengkap) untuk Kitchen. */
  _kitchenFullTeamSize() {
    return 4;
  }

  /** Urutan prioritas paket jobdesk (indeks 0 paling diutamakan). */
  _kitchenPriorityOrder() {
    return module.exports.KITCHEN_PRIORITY_ORDER || [
      'MAIN',
      'SUPPORT',
      'CHECKER',
      'RUNNER',
      'HELPER',
    ];
  }

  /**
   * Urutkan staff Kitchen menurut antrian tetap (`queueIndex`), lalu `orderIndex`
   * roster sebagai cadangan, lalu userId agar hasilnya pasti deterministik.
   */
  _sortKitchenByQueue(userIds, stateMap, rosterOrderMap = new Map()) {
    return [...userIds].sort((a, b) => {
      const qa = stateMap.get(a)?.queueIndex;
      const qb = stateMap.get(b)?.queueIndex;
      const va = Number.isFinite(qa) ? qa : Number.MAX_SAFE_INTEGER;
      const vb = Number.isFinite(qb) ? qb : Number.MAX_SAFE_INTEGER;
      if (va !== vb) return va - vb;
      const ra = rosterOrderMap.get(a) ?? Number.MAX_SAFE_INTEGER;
      const rb = rosterOrderMap.get(b) ?? Number.MAX_SAFE_INTEGER;
      if (ra !== rb) return ra - rb;
      return a - b;
    });
  }

  /** Ringkas paket jobdesk (array nama jobdesk) jadi kode peran, mis. "RUNNER+HELPER". */
  _kitchenPackagesAssigned(pack) {
    return (pack || [])
      .flatMap((name) => this._kitchenRolesOf(name))
      .join('+');
  }

  /**
   * Ambil state antrian untuk sekumpulan staff Kitchen.
   * Staff yang belum punya baris state dibuatkan otomatis (queueIndex mengikuti
   * urutan roster) supaya sistem tetap jalan walau seed belum dijalankan.
   */
  async _getOrSeedKitchenStates(positionId, rosterUserIds) {
    const rows = await prisma.kitchenJobdeskState.findMany({
      where: { positionId },
      select: { id: true, userId: true, queueIndex: true, effectiveFrom: true },
    });

    const stateMap = new Map(rows.map((r) => [r.userId, r]));
    const missing = rosterUserIds.filter((uid) => !stateMap.has(uid));

    if (!missing.length) return stateMap;

    // queueIndex untuk staff baru: lanjutkan dari yang tertinggi yang sudah ada.
    let nextIndex = rows.reduce((max, r) => Math.max(max, Number(r.queueIndex) || 0), -1) + 1;
    const today = toDateOnly(new Date());

    for (const uid of missing) {
      try {
        const created = await prisma.kitchenJobdeskState.create({
          data: { positionId, userId: uid, queueIndex: nextIndex, effectiveFrom: today },
          select: { id: true, userId: true, queueIndex: true, effectiveFrom: true },
        });
        stateMap.set(uid, created);
        nextIndex += 1;
      } catch (err) {
        // Balapan antar-request: baris sudah dibuat pihak lain, baca ulang.
        const existing = await prisma.kitchenJobdeskState.findFirst({
          where: { positionId, userId: uid },
          select: { id: true, userId: true, queueIndex: true, effectiveFrom: true },
        });
        if (existing) stateMap.set(uid, existing);
        else console.warn('[rotation] Gagal seed state jobdesk Kitchen:', err?.message);
      }
    }
    return stateMap;
  }

  /**
   * Bobot "seberapa berat" sebuah paket, untuk perataan jangka panjang.
   * Diambil dari jumlah jobdesk inti di dalamnya; paket gabungan (mis.
   * "Runner+Helper") pasti lebih berat daripada paket tunggal (mis. "Main Cook").
   */
  _kitchenPackageWeight(pack) {
    return (pack || []).filter((name) => this._kitchenRoleOf(name)).length || 1;
  }

  /**
   * Hitung, untuk tiap staff, total bobot jobdesk yang SUDAH pernah dipegang,
   * dari log historis. Berguna untuk audit keseimbangan beban jangka panjang.
   *
   * Catatan: KitchenJobdeskLog tidak menyimpan positionId (log dikunci per
   * user+tanggal), jadi beban dihitung untuk semua posisi Kitchen.
   *
   * @param {Number[]} userIds
   * @param {Date|null} since - hanya hitung log sejak tanggal ini
   * @returns {Map} userId -> bobot kumulatif
   */
  async _kitchenLoadFromLogs(userIds, since = null) {
    const load = new Map(userIds.map((u) => [u, 0]));
    if (!userIds.length) return load;

    try {
      const where = { userId: { in: userIds } };
      if (since) where.date = { gte: toDateOnly(since) };

      const logs = await prisma.kitchenJobdeskLog.findMany({
        where,
        select: { userId: true, packagesAssigned: true },
      });
      for (const log of logs) {
        const weight = String(log.packagesAssigned || '')
          .split('+')
          .filter(Boolean).length;
        load.set(log.userId, (load.get(log.userId) || 0) + weight);
      }
    } catch (err) {
      console.warn('[rotation] Gagal baca beban jobdesk dari log:', err?.message);
    }
    return load;
  }

  /**
   * Huruf rekap A–D dari sebuah roleCode ('CHECKER+PLATING' → ['C']).
   *
   * SATU hari dihitung SEKALI per huruf, sama persis dengan pengelompokan
   * laporan (JOBDESK_ROLES.group di scheduleService): 'Checker + Plating +
   * Dishwasher' menyumbang 1x C, bukan 3x. Ini metrik yang diukur laporan
   * bulanan, jadi rotasi harus mengincar angka yang sama.
   *
   * @param {String} roleCode - hasil _kitchenPackagesAssigned(), dipisah '+'
   * @returns {String[]} huruf unik, urutan A,B,C,D
   */
  _kitchenLettersOfRoleCode(roleCode) {
    const LETTER = {
      MAIN: 'A',
      SUPPORT: 'B',
      CHECKER: 'C',
      PLATING: 'C',
      DISHWASHER: 'C',
      RUNNER: 'D',
      HELPER: 'D',
    };
    const set = new Set();
    for (const code of String(roleCode || '').split('+').filter(Boolean)) {
      if (LETTER[code]) set.add(LETTER[code]);
    }
    return ['A', 'B', 'C', 'D'].filter((L) => set.has(L));
  }

  /** Huruf A–D dari satu paket jobdesk (lihat _kitchenLettersOfRoleCode). */
  _kitchenLettersOfPack(pack) {
    return this._kitchenLettersOfRoleCode(this._kitchenPackagesAssigned(pack));
  }

  /**
   * Kunci periode pemerataan untuk sebuah tanggal = bulan kalender 'YYYY-MM'.
   * Sama dengan jendela laporan bulanan (getKitchenJobdeskMonthlyReport).
   */
  _kitchenPeriodKey(dateObj) {
    const d = dateObj instanceof Date ? dateObj : new Date(dateObj);
    if (isNaN(d.getTime())) return null;
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  }

  /**
   * Jumlah huruf A–D yang sudah dipegang tiap staff di DALAM bulan yang sama
   * dengan `beforeDate` (sebelum tanggal itu), dibaca dari KitchenJobdeskLog.
   *
   * Inilah yang membuat rotasi tahan terhadap perubahan kehadiran. Sebelumnya
   * rotasi hanya memakai aritmetika tanggal (dayOffset % jumlah staff yang
   * masuk), sehingga setiap perubahan jumlah staff (3 ↔ 4 ↔ 5) mengacak fase
   * dan huruf tertentu menumpuk pada orang yang sama — terbukti pada data
   * Oktober 2026: kehadiran 4 staff identik, tetap menghasilkan A=10 vs D=6.
   *
   * Dibatasi satu bulan dengan sengaja: yang dinilai laporan adalah selisih
   * antar huruf DALAM satu bulan, jadi kompensasi terhadap ketimpangan bulan
   * lalu justru memunculkan ketimpangan baru di bulan berjalan.
   *
   * @param {Number[]} userIds
   * @param {Date|null} beforeDate - hitung log STRICTLY sebelum tanggal ini
   * @returns {Map} userId -> { A, B, C, D, total }
   */
  async _kitchenLetterCounts(userIds, beforeDate) {
    const blank = () => ({ A: 0, B: 0, C: 0, D: 0, total: 0 });
    const counts = new Map((userIds || []).map((u) => [u, blank()]));
    if (!counts.size || !beforeDate) return counts;

    try {
      const ref = beforeDate instanceof Date ? beforeDate : new Date(beforeDate);
      const periodStart = new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), 1));
      const logs = await prisma.kitchenJobdeskLog.findMany({
        where: {
          userId: { in: [...counts.keys()] },
          date: { gte: periodStart, lt: toDateOnly(ref) },
        },
        select: { userId: true, roleCode: true },
      });
      for (const log of logs) {
        const c = counts.get(log.userId);
        if (!c) continue;
        const letters = this._kitchenLettersOfRoleCode(log.roleCode);
        for (const L of letters) c[L] += 1;
        c.total += letters.length;
      }
    } catch (err) {
      console.warn('[rotation] Gagal baca jumlah huruf jobdesk dari log:', err?.message);
    }
    return counts;
  }

  /**
   * Satukan hitungan huruf semua pemegang satu slot (penggantian pegawai).
   *
   * Tanpa ini pegawai pengganti mulai dari 0 di tengah bulan, dianggap "paling
   * timpang", lalu mengambil huruf yang sama berturut-turut. Objeknya sengaja
   * DIBAGI, jadi penambahan lewat salah satu pemegang terlihat oleh yang lain.
   */
  _shareSlotCounts(counts, slotOwners) {
    for (const owners of slotOwners.values()) {
      if (owners.length < 2) continue;
      const shared = { A: 0, B: 0, C: 0, D: 0, total: 0 };
      for (const uid of owners) {
        const c = counts.get(uid);
        if (c) for (const k of Object.keys(shared)) shared[k] += c[k] || 0;
      }
      owners.forEach((uid) => counts.set(uid, shared));
    }
    return counts;
  }

  /**
   * Tambah `counts` dengan keputusan satu hari. Dipakai saat men-generate
   * beberapa hari sekaligus supaya hari berikutnya melihat hasil hari
   * sebelumnya (menjamin merata DI DALAM minggu yang sama, bukan hanya
   * antar-minggu).
   *
   * @param {Map} counts - userId -> { A, B, C, D, total }
   * @param {Map} assign - hasil _assignKitchenByQueue untuk satu hari
   */
  _applyKitchenDayToCounts(counts, assign) {
    const blank = () => ({ A: 0, B: 0, C: 0, D: 0, total: 0 });
    for (const [uid, entry] of assign || []) {
      const c = counts.get(uid) || blank();
      const letters = this._kitchenLettersOfRoleCode(entry?.roleCode || '');
      for (const L of letters) c[L] = (c[L] || 0) + 1;
      c.total = (c.total || 0) + letters.length;
      counts.set(uid, c);
    }
    return counts;
  }

  /**
   * Bentuk satu baris log keputusan jobdesk Kitchen; dipakai bersama oleh
   * generateWeek (mingguan) dan distributeKitchenJobdesksForDates (swap/off-day)
   * supaya kedua jalur penulis jadwal menulis log dengan bentuk identik.
   *
   * @param {Date} date - tanggal kerja (UTC midnight)
   * @param {Number} userId
   * @param {String} station - nama jobdesk gabungan
   * @param {Number} workingCount - berapa staff masuk kerja hari itu
   * @returns {Object} baris siap createMany()
   */
  _kitchenLogRow(date, userId, station, workingCount = 0) {
    return {
      date,
      userId,
      roleCode: station
        .split(' + ')
        .flatMap((name) => this._kitchenRolesOf(name))
        .join('+'),
      packagesAssigned: station,
      workingCount,
      rotationVersion: 2,
    };
  }

  /**
   * Tulis log jobdesk Kitchen secara idempoten: hapus log lama pada rentang
   * sama, lalu tulis ulang (generate ulang menimpa, bukan menggandakan).
   *
   * Dua pemanggil wajib: generateWeek (rentang penuh/minggu) dan
   * distributeKitchenJobdesksForDates (per tanggal, dibatasi userIds yang
   * jobdesknya ditulis ulang, supaya log staff manual override tidak terhapus).
   *
   * @param {Object[]} logs - baris dari _kitchenLogRow()
   * @param {Date|Object} dateFilter - satu Date, atau { gte, lte } / { in }
   * @param {Number[]|null} userIds - batasi penghapusan ke user ini saja
   * @returns {Number} jumlah baris yang ditulis
   */
  async _writeKitchenJobdeskLogs(logs, dateFilter, userIds = null) {
    const where = { date: dateFilter };
    if (userIds) where.userId = { in: userIds };
    await prisma.kitchenJobdeskLog.deleteMany({ where });
    if (logs && logs.length) {
      await prisma.kitchenJobdeskLog.createMany({ data: logs });
    }
    return logs ? logs.length : 0;
  }

  /**
   * Samakan log jobdesk Kitchen dengan jadwal yang baru diubah, supaya laporan
   * dan pemerataan generate berikutnya menghitung jobdesk yang sebenarnya.
   * Kegagalan hanya dicatat: jadwalnya sendiri sudah tersimpan.
   *
   * @param {Array<{userId:Number, date:String, isOffDay:Boolean, kitchenStation:String|null}>} cells
   */
  async syncKitchenJobdeskLogs(cells) {
    try {
      for (const iso of [...new Set(cells.map((c) => c.date))]) {
        const date = new Date(`${iso}T00:00:00Z`);
        const day = cells.filter((c) => c.date === iso);
        const onDuty = await prisma.userSchedule.count({
          where: {
            date,
            isOffDay: false,
            OR: [{ user: { department: 'KITCHEN', isActive: true } }, { temporaryDepartment: 'KITCHEN' }],
          },
        });
        const logs = day
          .filter((c) => !c.isOffDay && c.kitchenStation)
          .map((c) => this._kitchenLogRow(date, c.userId, c.kitchenStation, onDuty))
          .filter((row) => row.roleCode); // jobdesk posisi lain (mis. Bar) tidak dicatat
        await this._writeKitchenJobdeskLogs(logs, date, day.map((c) => c.userId));
      }
    } catch (err) {
      console.warn('[rotation] Gagal menyamakan log jobdesk:', err?.message);
    }
  }

  /**
   * Tentukan siapa dapat jobdesk apa untuk satu hari, memakai antrian tetap.
   *
   * Aturan (v3 — pemerataan huruf A–D):
   *   1. Staff diurutkan menurut `queueIndex` (permanent) — kehadiran orang lain
   *      TIDAK mengubah urutan ini.
   *   2. Paket yang tersedia hari itu diurutkan menurut KITCHEN_PRIORITY_ORDER
   *      (hanya untuk penamaan pelaporan; BUKAN penentu siapa-dapat-apa).
   *   3. Setiap staff mengambil paket yang HURUFNYA paling jarang ia pegang
   *      dalam periode berjalan (`counts`). Yang paling timpang dilayani dulu.
   *      Ini menggantikan `dayOffset % jumlah staff` lama: rotasi lama kacau
   *      setiap kali jumlah staff berubah (3 ↔ 4 ↔ 5 karena libur/sakit) dan
   *      membuat satu huruf menumpuk pada orang yang sama.
   *   4. `dayOffset` tetap dipakai, tapi HANYA sebagai tie-break terakhir
   *      (giliran duduk), supaya keputusan tetap deterministik dan berputar.
   *   5. Staff berlebih (mis. 5 staff, 4 paket) ikut paket PENUH, bukan
   *      potongan kosong — tidak ada lagi staff bekerja tanpa jobdesk.
   *
   * @param {String[]} jobdeskList - nama jobdesk posisi (urut orderIndex)
   * @param {Number[]} workingUserIds - staff yang MASUK KERJA hari itu
   * @param {Map} stateMap - userId -> { queueIndex }
   * @param {Map} rosterOrderMap - userId -> orderIndex roster (cadangan urutan)
   * @param {Number} dayOffset - hari-dalam-bulan (tanggal − 1, lihat
   *   dayOffsetOfMonth) — direset tiap tanggal 1; HANYA tie-break, bukan
   *   penentu utama siapa-dapat-apa
   * @param {Map} counts - userId -> { A, B, C, D, total } huruf yang sudah
   *   dipikul tiap staff dalam periode berjalan (lihat _kitchenLetterCounts)
   * @param {Map} [preassigned] - userId -> jobdesk yang SUDAH dipastikan
   *   (manual override admin) untuk hari itu. Staf ini tidak ikut berbagi
   *   paket, dan huruf yang sudah mereka pegang tidak dibagikan lagi.
   * @returns {Map} userId -> { jobs: String[], roleCode: String }
   */
  _assignKitchenByQueue(
    jobdeskList,
    workingUserIds,
    stateMap,
    rosterOrderMap = new Map(),
    dayOffset = 0,
    counts = new Map(),
    preassigned = new Map()
  ) {
    const result = new Map();
    if (!workingUserIds.length) return result;

    const ordered = this._sortKitchenByQueue(workingUserIds, stateMap, rosterOrderMap);

    // ---- Jobdesk yang sudah dipastikan (manual override admin) ----
    // Bug lama: staff terkunci tetap dihitung sebagai pemakan paket, tetapi
    // hasil rotasinya dibuang saat menulis DB (barisnya dipertahankan). Paket
    // yang mereka "ambil" karena itu lenyap → satu huruf kosong di kalender,
    // huruf lain dobel. Terukur pada 2026-10-07: 3 staff, ketiganya huruf D,
    // huruf A/B/C kosong. Sekarang nilai admin dipakai apa adanya dan hurufnya
    // dicatat sebagai sudah terisi.
    const lockedJobs = new Map();
    for (const [uid, jobs] of preassigned || []) {
      const list = (Array.isArray(jobs) ? jobs : String(jobs || '').split(' + '))
        .map((x) => String(x || '').trim())
        .filter(Boolean);
      if (!list.length) continue;
      lockedJobs.set(uid, list);
      result.set(uid, {
        jobs: list,
        roleCode: this._kitchenPackagesAssigned(list),
      });
    }

    // Huruf yang sudah terisi oleh jobdesk terkunci hari ini.
    const lockedLetters = new Set();
    for (const jobs of lockedJobs.values()) {
      for (const L of this._kitchenLettersOfRoleCode(this._kitchenPackagesAssigned(jobs))) {
        lockedLetters.add(L);
      }
    }

    // Jumlah staff hari ini = staf bebas + staf terkunci. Paket dibuat untuk
    // TOTAL itu. Kalau hanya staf bebas yang dihitung (jalur redistribusi
    // swap/off-day mengeluarkan staf terkunci dari `workingUserIds`), satu staf
    // bebas bisa kebagian SEMUA jobdesk — kelebihan beban walau huruf C/D
    // sebenarnya sudah dipegang staf terkunci.
    const workingSet = new Set(workingUserIds);
    let lockedOutsidePool = 0;
    for (const uid of lockedJobs.keys()) {
      if (!workingSet.has(uid)) lockedOutsidePool += 1;
    }

    const packages = this.buildKitchenPackages(jobdeskList, ordered.length + lockedOutsidePool);
    if (!packages.length) return result;

    // Paket yang SELURUH hurufnya sudah dipegang staff terkunci tidak perlu
    // dibagikan lagi; paket lain (termasuk yang hanya menambah satu huruf
    // baru) tetap dibagikan supaya tidak ada station kosong.
    // Runner dan Helper (5 orang) sama-sama huruf D, jadi keduanya dicek per
    // jobdesk: Helper yang terkunci tidak boleh menghilangkan Runner.
    const lockedRoles = new Set(
      [...lockedJobs.values()].flatMap((jobs) => this._kitchenPackagesAssigned(jobs).split('+')),
    );
    const letterKey = (pack) => this._kitchenLettersOfPack(pack).join('');
    const openPacks = packages
      .filter((pack) => {
        const letters = this._kitchenLettersOfPack(pack);
        if (!letters.length || !letters.every((L) => lockedLetters.has(L))) return true;
        const sharesLetter = packages.filter((p) => letterKey(p) === letterKey(pack)).length > 1;
        return sharesLetter && !pack.flatMap((name) => this._kitchenRolesOf(name)).every((r) => lockedRoles.has(r));
      })
      // Salah satu masakan sudah dikunci admin → sisakan pasangannya saja.
      .map((pack) => pack.map((name) => {
        if (!isMainAndSupport(name)) return name;
        if (lockedRoles.has('MAIN')) return 'Support Cook';
        return lockedRoles.has('SUPPORT') ? 'Main Cook' : name;
      }));

    const pool = ordered.filter((uid) => !lockedJobs.has(uid));
    if (!pool.length) return result;

    // Staff otomatis lebih sedikit dari paket terbuka → paket sisanya DIGABUNG
    // dari belakang (aturan yang sama dengan buildKitchenPackages: sisa paket
    // digabung ke paket sebelumnya). Tanpa ini satu staff hanya mengambil
    // satu paket dan huruf paket lain tetap kosong, mis. 2 staff terkunci di
    // D + 1 staff bebas: paket A,B,C harus dipegang orang itu supaya A–D penuh.
    const open = this._mergeKitchenPacks(openPacks, pool.length);
    // Sebaliknya, bila ada yang bakal dobel, Runner + Helper dipecah dulu.
    const pair = open.findIndex((pack) => pack.join('+') === 'Runner+Helper');
    if (pair !== -1 && open.length < pool.length) open.splice(pair, 1, ['Runner'], ['Helper']);

    if (!open.length) {
      // Semua station sudah terisi jobdesk terkunci — staff sisanya ikut
      // paket paling ringan agar tetap punya jobdesk (bukan bekerja kosong).
      const lightest = packages[packages.length - 1];
      pool.forEach((uid) =>
        result.set(uid, {
          jobs: lightest,
          roleCode: this._kitchenPackagesAssigned(lightest),
        })
      );
      return result;
    }

    if (open.length === 1) {
      pool.forEach((uid) =>
        result.set(uid, {
          jobs: open[0],
          roleCode: this._kitchenPackagesAssigned(open[0]),
        })
      );
      return result;
    }
    return this._spreadKitchenPackages(pool, open, dayOffset, result, counts);
  }

  /**
   * Bagikan paket jobdesk ke staff (dipisah agar mudah diuji & dibaca).
   *
   * Strategi "greedy pemerataan huruf":
   *   - Paket diurutkan menurut KITCHEN_PRIORITY_ORDER (slot 0 = jobdesk
   *     paling utama) — dipakai untuk penamaan pelaporan, bukan penentu
   *     siapa-dapat-apa.
   *   - Setiap paket diberikan ke staff yang jumlah huruf paket itu paling
   *     SEDIKIT di riwayat (`counts`). Imbang → total huruf terkecil → urutan
   *     rotasi harian. Dengan kata lain rotasi tetap jalan, tapi hanya sebagai
   *     TIE-BREAK, bukan penentu — sehingga perubahan jumlah staff yang masuk
   *     (3 ↔ 4 ↔ 5) tidak lagi mengacak fase dan menumpuk huruf pada satu orang.
   *   - Staff berlebih (mis. 5 staff, 4 paket): sisa staff ikut paket yang
   *     hurufnya paling kurang mereka pegang, memegang paket PENUH — bukan
   *     potongan kosong (bug lama membuat staff ke-5 tanpa jobdesk sama sekali).
   *
   * @param {Array} ordered - userId terurut antrian (_sortKitchenByQueue)
   * @param {Array} packages - hasil buildKitchenPackages (belum prioritas)
   * @param {Number} dayOffset
   * @param {Map} result - diisi userId -> { jobs, roleCode }
   * @param {Map} counts - userId -> { A, B, C, D, total }
   */
  _spreadKitchenPackages(ordered, packages, dayOffset, result, counts = new Map()) {
    const priority = this._kitchenPriorityOrder();
    const rankOf = (pack) => {
      const first = (pack || []).map((x) => this._kitchenRoleOf(x)).find(Boolean);
      const idx = priority.indexOf(first);
      return idx === -1 ? priority.length : idx;
    };

    const slotPacks = [...packages].sort((x, y) => rankOf(x) - rankOf(y));
    if (!slotPacks.length) return result;

    const zero = () => ({ A: 0, B: 0, C: 0, D: 0, total: 0 });
    const counterOf = (uid) => counts.get(uid) || zero();
    const n = ordered.length || 1;
    const seatOf = new Map(ordered.map((uid, i) => [uid, i]));
    const turnOf = (uid) => {
      const seat = seatOf.get(uid);
      return seat == null ? Number.MAX_SAFE_INTEGER : ((seat - dayOffset) % n + n) % n;
    };
    // Banding dua kunci greedy: [puncak huruf, jumlah huruf tujuan, total, giliran].
    const better = (a, b) => {
      for (let i = 0; i < a.length; i += 1) {
        if (a[i] !== b[i]) return a[i] - b[i];
      }
      return 0;
    };

    // Staff yang paling timpang (max huruf tertinggi) diisi lebih dulu, lalu
    // tiap staff mengambil paket yang hurufnya paling JARANG mereka pegang.
    // Dengan begitu staff yang jarang masuk (kehadiran lebih sedikit) TIDAK
    // menumpuk di slot awal (Main/Support) gara-gara total harinya kecil —
    // mereka tetap mendapat campuran A–D.
    const behindOf = (uid) => {
      const c = counterOf(uid);
      return Math.max(c.A || 0, c.B || 0, c.C || 0, c.D || 0);
    };
    const pool = [...ordered].sort((a, b) => {
      const da = behindOf(a);
      const db = behindOf(b);
      if (da !== db) return db - da;
      const ta = counterOf(a).total || 0;
      const tb = counterOf(b).total || 0;
      if (ta !== tb) return tb - ta;
      return turnOf(a) - turnOf(b);
    });
    const pickPack = (uid, candidates) => {
      const c = counterOf(uid);
      let bestPack = candidates[0];
      let bestKey = null;
      for (let k = 0; k < candidates.length; k += 1) {
        const pack = candidates[k];
        const letters = this._kitchenLettersOfPack(pack);
        const key = [
          letters.length ? Math.max(...letters.map((L) => c[L] || 0)) : 0,
          letters.reduce((s, L) => s + (c[L] || 0), 0),
          rankOf(pack),
        ];
        if (bestKey === null || better(key, bestKey) < 0) {
          bestKey = key;
          bestPack = pack;
        }
      }
      return bestPack;
    };

    const assigned = new Map(); // uid -> pack
    const remaining = [...slotPacks];
    for (const uid of pool) {
      if (!remaining.length) break;
      const pack = pickPack(uid, remaining);
      remaining.splice(remaining.indexOf(pack), 1);
      assigned.set(uid, pack);
    }

    // Yang memilih terakhir hanya mendapat sisa. Saat 5 orang masuk sisanya
    // sering D (Runner dan Helper sama-sama D) dan menumpuk di orang yang sama,
    // jadi dua orang ditukar selama itu membuat hitungan huruf lebih rata.
    const costOf = (uid, pack) =>
      this._kitchenLettersOfPack(pack).reduce((sum, L) => sum + (counterOf(uid)[L] || 0), 0);
    const holders = [...assigned.keys()];
    for (let swapped = true; swapped;) {
      swapped = false;
      for (const x of holders) {
        for (const y of holders) {
          const [px, py] = [assigned.get(x), assigned.get(y)];
          if (costOf(x, py) + costOf(y, px) < costOf(x, px) + costOf(y, py)) {
            assigned.set(x, py);
            assigned.set(y, px);
            swapped = true;
          }
        }
      }
    }
    for (const [uid, pack] of assigned) {
      result.set(uid, { jobs: pack, roleCode: this._kitchenPackagesAssigned(pack) });
    }

    // Staff berlebih (mis. 5 staff, 4 paket): ambil paket PENUH yang hurufnya
    // paling jarang mereka pegang, bukan potongan kosong (bug lama: staff ke-5
    // bekerja tanpa jobdesk sama sekali).
    for (const uid of pool) {
      if (assigned.has(uid)) continue;
      const bestPack = pickPack(uid, slotPacks);
      result.set(uid, { jobs: bestPack, roleCode: this._kitchenPackagesAssigned(bestPack) });
    }

    return result;
  }
}

module.exports = new RotationService();

// Diekspor supaya tes & pemanggil luar bisa memverifikasi fase antrian Kitchen
// benar-benar di-reset setiap tanggal 1 (lihat dayOffsetOfMonth).
module.exports.dayOffsetOfMonth = dayOffsetOfMonth;

/**
 * Urutan prioritas jobdesk Kitchen — dipakai untuk menentukan staff mana
 * yang mendapat paket jobdesk tertentu saat jumlah staff terbatas.
 *
 * Diurutkan dari yang paling menentukan (paling awal). Semakin kecil indeksnya,
 * semakin diutamakan saat paket jobdesk dialokasikan ke staf menurut antrian.
 * Ini konstanta kode, BUKAN data DB: mengubahnya harus lewat perubahan kode
 * yang ter-review, bukan edit baris tabel.
 */
module.exports.KITCHEN_PRIORITY_ORDER = [
  'MAIN',
  'SUPPORT',
  'CHECKER',
  'RUNNER',
  'HELPER',
];

// Huruf stasiun yang wajib terisi tiap hari operasional (dipakai tes coverage).
module.exports.KITCHEN_LETTERS = KITCHEN_LETTERS;
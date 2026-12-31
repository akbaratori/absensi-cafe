const iso = (d) => new Date(d).toISOString().slice(0, 10);

/**
 * Siapa LIBUR kapan menurut satu OffDayRequest yang sudah APPROVED.
 *  - Tukar dengan rekan: pemohon libur di workDate, rekan libur di offDate.
 *  - SOLO (pindah libur sendiri): pemohon libur di workDate.
 *  - Permintaan lama tanpa rekan: pemohon libur di offDate.
 *
 * @returns {Array<{userId: number, date: string}>}
 */
function offDaysOfRequest(r) {
  if (r.mode === 'SOLO') return [{ userId: r.userId, date: iso(r.workDate) }];
  if (r.targetUserId == null) return [{ userId: r.userId, date: iso(r.offDate) }];
  return [
    { userId: r.userId, date: iso(r.workDate) },
    { userId: r.targetUserId, date: iso(r.offDate) },
  ];
}

module.exports = { offDaysOfRequest };

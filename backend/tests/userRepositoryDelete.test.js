// Prisma di-mock: test memeriksa urutan & isi transaksi hapus user, bukan DB.
jest.mock('../src/utils/database', () => {
  const op = (name) => jest.fn((args) => ({ __op: name, args }));
  return {
    $transaction: jest.fn(),
    $disconnect: jest.fn().mockResolvedValue(undefined),
    shiftSwap: { deleteMany: op('shiftSwap.deleteMany') },
    offDayRequest: { deleteMany: op('offDayRequest.deleteMany') },
    backupAssignment: { deleteMany: op('backupAssignment.deleteMany') },
    manualOffDay: { deleteMany: op('manualOffDay.deleteMany') },
    weeklySchedule: { deleteMany: op('weeklySchedule.deleteMany') },
    user: {
      delete: op('user.delete'),
      deleteMany: op('user.deleteMany'),
    },
  };
});

const prisma = require('../src/utils/database');
const userRepository = require('../src/repositories/userRepository');

/**
 * Hapus user yang punya riwayat tukar shift / tukar libur.
 *
 * Kasus nyata: user Juli & Nhelam gagal dihapus karena relasi wajib
 * `ShiftSwap.Requester`, user Indy karena `OffDayRequest.user`
 * (P2014, relationMode "prisma"). Repository wajib menghapus baris penahan
 * itu dalam transaksi yang SAMA dengan penghapusan user.
 */
describe('userRepository.delete — bersihkan data penahan dalam satu transaksi', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('menghapus tukar shift, tukar libur, backup, libur manual, jadwal mingguan, lalu user', async () => {
    prisma.$transaction.mockResolvedValue([
      { count: 2 }, { count: 1 }, { count: 0 }, { count: 3 }, { count: 4 },
      { id: 7, username: 'juli' },
    ]);

    const result = await userRepository.delete(7);

    const ops = prisma.$transaction.mock.calls[0][0];
    expect(ops.map((o) => o.__op)).toEqual([
      'shiftSwap.deleteMany',
      'offDayRequest.deleteMany',
      'backupAssignment.deleteMany',
      'manualOffDay.deleteMany',
      'weeklySchedule.deleteMany',
      'user.delete',
    ]);

    // Pemohon DAN target tukar shift (keduanya relasi wajib).
    expect(ops[0].args.where).toEqual({
      OR: [{ requesterId: { in: [7] } }, { targetUserId: { in: [7] } }],
    });
    expect(ops[1].args.where).toEqual({ userId: { in: [7] } });
    expect(ops[2].args.where).toEqual({
      OR: [{ absentUserId: { in: [7] } }, { backupUserId: { in: [7] } }],
    });
    expect(ops[5].args).toEqual({ where: { id: 7 } });

    expect(result).toEqual({
      user: { id: 7, username: 'juli' },
      related: { shiftSwaps: 2, offDayRequests: 1, backupAssignments: 0, manualOffDays: 3, weeklySchedules: 4 },
    });
  });

  it('kalau transaksi gagal, error diteruskan (data terkait ikut di-rollback DB)', async () => {
    prisma.$transaction.mockRejectedValue(Object.assign(new Error('boom'), { code: 'P2014' }));

    await expect(userRepository.delete(7)).rejects.toMatchObject({ code: 'P2014' });
  });
});

describe('userRepository.deleteManyByIds — hapus massal', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('membersihkan data penahan semua id lalu deleteMany dalam satu transaksi', async () => {
    prisma.$transaction.mockResolvedValue([
      { count: 1 }, { count: 2 }, { count: 0 }, { count: 0 }, { count: 0 }, { count: 2 },
    ]);

    const result = await userRepository.deleteManyByIds([11, 12]);

    const ops = prisma.$transaction.mock.calls[0][0];
    expect(ops[ops.length - 1]).toEqual({
      __op: 'user.deleteMany',
      args: { where: { id: { in: [11, 12] } } },
    });
    expect(ops[1].args.where).toEqual({ userId: { in: [11, 12] } });
    expect(result.count).toBe(2);
    expect(result.related).toMatchObject({ shiftSwaps: 1, offDayRequests: 2 });
  });

  it('daftar kosong tidak membuka transaksi', async () => {
    const result = await userRepository.deleteManyByIds([]);

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(result.count).toBe(0);
  });
});

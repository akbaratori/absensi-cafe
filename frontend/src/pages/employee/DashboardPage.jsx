import { useState, useEffect, useRef, useCallback } from 'react';
import { useAuth } from '../../contexts/AuthContext';
import { useSearchParams } from 'react-router-dom';
import { Clock, Camera, RefreshCw } from 'lucide-react';
import Webcam from 'react-webcam';
import Card from '../../components/shared/Card';
import Button from '../../components/shared/Button';
import SwapRequestModal from '../../components/modals/SwapRequestModal';
import SwapInboxModal from '../../components/modals/SwapInboxModal';
import OffDayRequestModal from '../../components/modals/OffDayRequestModal';
import OffDayInboxModal from '../../components/modals/OffDayInboxModal';
import LatePenaltyWidget from '../../components/employee/LatePenaltyWidget';
import ClockOutReminderBanner from '../../components/employee/ClockOutReminderBanner';
import { getTodayAttendance, clockIn, clockOut, getMonthlySummary } from '../../services/attendanceService';
import { getUserSchedule } from '../../services/scheduleService';
import { getLeaveQuota } from '../../services/leaveService';
import { getInbox } from '../../services/swapService';
import { getOffDayInbox } from '../../services/offDayService';
import { formatTime, formatStatus, getStatusBadgeClass, formatDate } from '../../utils/formatters';
import { showSuccess, showError } from '../../hooks/useToast';
import Badge from '../../components/shared/Badge';

const DashboardPage = () => {
  const { user } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const [currentTime, setCurrentTime] = useState(new Date());
  const [todayData, setTodayData] = useState(null);
  const [monthlySummary, setMonthlySummary] = useState(null);
  const [leaveQuota, setLeaveQuota] = useState(null);
  const [upcomingSchedule, setUpcomingSchedule] = useState([]);
  const [showSwapModal, setShowSwapModal] = useState(false);
  const [showInboxModal, setShowInboxModal] = useState(false);
  const [showOffDayModal, setShowOffDayModal] = useState(false);
  const [showOffDayInboxModal, setShowOffDayInboxModal] = useState(false);
  const [inboxCount, setInboxCount] = useState(0);
  const [offDayInboxCount, setOffDayInboxCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState(false);
  const [actionLoading, setActionLoading] = useState(false);
  const webcamRef = useRef(null);

  const capturePhoto = useCallback(() => {
    const imageSrc = webcamRef.current?.getScreenshot();
    return imageSrc;
  }, [webcamRef]);

  // Update current time every second
  useEffect(() => {
    const timer = setInterval(() => {
      setCurrentTime(new Date());
    }, 1000);

    return () => clearInterval(timer);
  }, []);

  // Fetch today's attendance
  const fetchTodayAttendance = async () => {
    try {
      const response = await getTodayAttendance();
      setTodayData(response.data);
      setFetchError(false);
    } catch (error) {
      console.error('Failed to fetch today\'s attendance:', error);
      setFetchError(true);
    } finally {
      setLoading(false);
    }
  };

  // Fetch monthly summary
  const fetchMonthlySummary = async () => {
    try {
      const currentMonth = new Date().toISOString().slice(0, 7); // YYYY-MM format
      const response = await getMonthlySummary(currentMonth);
      setMonthlySummary(response.data);
    } catch (error) {
      console.error('Failed to fetch monthly summary:', error);
    }
  };

  // Fetch leave quota
  const fetchLeaveQuota = async () => {
    try {
      const response = await getLeaveQuota();
      // API shape: { status, data: { used, quota, remaining, breakdown } }
      // axios wraps body into response.data, so actual payload is response.data.data
      const payload = response.data?.data ?? response.data;
      setLeaveQuota(payload);
    } catch (error) {
      console.error('Failed to fetch leave quota:', error);
    }
  };

  // Fetch upcoming 3 days schedule
  const fetchUpcomingSchedule = async () => {
    if (!user) return;
    try {
      const today = new Date();
      // Start from tomorrow
      const startDate = new Date(today);
      startDate.setDate(today.getDate() + 1);

      // End 3 days from tomorrow
      const endDate = new Date(startDate);
      endDate.setDate(startDate.getDate() + 2);

      const response = await getUserSchedule(
        user.id,
        startDate.toISOString().split('T')[0],
        endDate.toISOString().split('T')[0]
      );
      setUpcomingSchedule(response.data);
    } catch (error) {
      console.error('Failed to fetch upcoming schedule:', error);
    }
  };

  useEffect(() => {
    if (user) {
      fetchTodayAttendance();
      fetchMonthlySummary();
      fetchLeaveQuota();
      fetchUpcomingSchedule();
      fetchInboxCount();
    }
  }, [user]);

  // Fetch jumlah permintaan tukar shift yang menunggu respons user ini
  const fetchInboxCount = async () => {
    try {
      const [swapRes, offDayRes] = await Promise.all([getInbox(), getOffDayInbox()]);
      const swapData = swapRes.data?.data ?? swapRes.data ?? [];
      const offDayData = offDayRes.data?.data ?? offDayRes.data ?? [];
      setInboxCount(Array.isArray(swapData) ? swapData.length : 0);
      setOffDayInboxCount(Array.isArray(offDayData) ? offDayData.length : (offDayData?.requests?.length ?? 0));
    } catch {
      // Tidak kritikal — tidak perlu tampilkan error
    }
  };

  // Auto-buka SwapInboxModal jika URL mengandung ?inbox=1
  // (misal: klik notifikasi "Permintaan Tukar Shift Baru" dari TopBar)
  useEffect(() => {
    if (searchParams.get('inbox') === '1') {
      setShowInboxModal(true);
      // Hapus query param agar Back button tidak re-trigger
      setSearchParams({}, { replace: true });
    }
  }, [searchParams]);

  // Face Detection Logic
  const [model, setModel] = useState(null);
  const [faceDetected, setFaceDetected] = useState(false);
  const [bypassFaceDetection, setBypassFaceDetection] = useState(false);

  useEffect(() => {
    const loadModel = async () => {
      try {
        await import('@tensorflow/tfjs'); // Load tfjs dynamically or ensure it's imported
        const blazeface = await import('@tensorflow-models/blazeface');
        const loadedModel = await blazeface.load();
        setModel(loadedModel);
      } catch (err) {
        console.error('Failed to load face detection model', err);
        showError("Gagal memuat sistem deteksi wajah. Silakan refresh halaman.");
        setFaceDetected(false); // Fail closed check
      }
    };
    loadModel();
  }, []);

  const detectFace = useCallback(async () => {
    if (
      typeof webcamRef.current !== "undefined" &&
      webcamRef.current !== null &&
      webcamRef.current.video.readyState === 4 &&
      model
    ) {
      const video = webcamRef.current.video;
      const predictions = await model.estimateFaces(video, false);

      if (predictions.length > 0) {
        // Check confidence score (probability)
        // BlazeFace returns probability as an array, e.g., [0.998]
        const confidence = predictions[0].probability ? predictions[0].probability[0] : 0;

        // Threshold: 0.85 (85%) confidence required
        if (confidence > 0.85) {
          setFaceDetected(true);
        } else {
          setFaceDetected(false);
        }
      } else {
        setFaceDetected(false);
      }
    }
  }, [model]);

  useEffect(() => {
    let interval;
    if (model) {
      interval = setInterval(() => {
        detectFace();
      }, 500); // Check every 500ms
    }
    return () => clearInterval(interval);
  }, [model, detectFace]);

  const handleClockIn = async () => {
    setActionLoading(true);

    try {
      // Capture photo
      const photo = capturePhoto();
      if (!photo) {
        throw new Error('Gagal mengambil foto. Pastikan kamera aktif.');
      }

      // Get user location
      let location = null;
      if (navigator.geolocation) {
        try {
          const position = await new Promise((resolve, reject) => {
            navigator.geolocation.getCurrentPosition(resolve, reject, {
              enableHighAccuracy: true,
              timeout: 10000,
              maximumAge: 0,
            });
          });
          location = {
            latitude: position.coords.latitude,
            longitude: position.coords.longitude,
            accuracy: position.coords.accuracy,
          };
        } catch (geoError) {
          console.warn('Geolocation failed:', geoError);
          // Continue without location
        }
      }

      await clockIn(location, null, photo);
      showSuccess('Berhasil absen masuk!');
      await fetchTodayAttendance();
    } catch (error) {
      const message = error.response?.data?.error?.message || error.message || 'Gagal absen masuk';
      showError(message);
    } finally {
      setActionLoading(false);
    }
  };

  const handleClockOut = async () => {
    setActionLoading(true);

    try {
      // Capture photo
      const photo = capturePhoto();
      if (!photo) {
        throw new Error('Gagal mengambil foto. Pastikan kamera aktif.');
      }

      // Get user location
      let location = null;
      if (navigator.geolocation) {
        try {
          const position = await new Promise((resolve, reject) => {
            navigator.geolocation.getCurrentPosition(resolve, reject, {
              enableHighAccuracy: true,
              timeout: 10000,
              maximumAge: 0,
            });
          });
          location = {
            latitude: position.coords.latitude,
            longitude: position.coords.longitude,
            accuracy: position.coords.accuracy,
          };
        } catch (geoError) {
          console.warn('Geolocation failed:', geoError);
          // Continue without location
        }
      }

      await clockOut(location, photo);
      showSuccess('Berhasil absen pulang!');
      await fetchTodayAttendance();
    } catch (error) {
      const message = error.response?.data?.error?.message || error.message || 'Gagal absen pulang';
      showError(message);
    } finally {
      setActionLoading(false);
    }
  };

  const formatDateTime = (date) => {
    return new Date(date).toLocaleString('id-ID', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="animate-pulse text-gray-400">Loading...</div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Pengingat absen pulang — muncul setelah login */}
      <ClockOutReminderBanner />

      {/* Banner Terlambat Hari Ini */}
      {todayData?.status === 'late' && (
        <div className="flex items-center gap-3 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-xl px-5 py-3 animate-pulse-once">
          <span className="text-2xl">⚠️</span>
          <div>
            <p className="font-bold text-red-700 dark:text-red-300 text-sm">Kamu terlambat hari ini!</p>
            <p className="text-xs text-red-600 dark:text-red-400">
              Masuk jam <strong>{todayData?.clockIn ? new Date(todayData.clockIn).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }) : '-'}</strong> — akan dikenakan potongan keterlambatan.
            </p>
          </div>
        </div>
      )}

      {/* Header */}
      <div>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white">
          Selamat datang kembali! {formatDateTime(currentTime)}
        </h1>
        <p className="text-gray-600 dark:text-gray-400 mt-1">Berikut ringkasan absensi Anda hari ini</p>
        <div className="mt-2 flex flex-col items-start gap-2">
          <div className="inline-flex flex-wrap items-center gap-2">
            <span className="px-3 py-1 rounded-full text-sm font-medium bg-purple-100 text-purple-800 dark:bg-purple-900/30 dark:text-purple-300">
              {(() => {
                // Jika hari libur — jangan tampilkan shift apapun
                if (todayData?.isOffDay) return 'Hari Libur';
                // Jika tidak ada jadwal atau gagal fetch — tampilkan peringatan
                if (todayData?.noSchedule || fetchError) return 'Belum Dijadwalkan';
                // Cek dari jadwal harian (UserSchedule) dulu — paling akurat
                if (todayData?.schedule && typeof todayData.schedule === 'object' && todayData.schedule.name) {
                  return `Shift: ${todayData.schedule.name} (${todayData.schedule.startTime?.slice(0, 5)} - ${todayData.schedule.endTime?.slice(0, 5)})`;
                }
                // Fallback ke shift default user — hanya jika tidak libur
                if (user?.shift && typeof user.shift === 'object' && user.shift.name) {
                  return `Shift: ${user.shift.name} (${user.shift.startTime?.slice(0, 5)} - ${user.shift.endTime?.slice(0, 5)})`;
                }
                // Fallback terakhir — tidak ada data shift
                return 'Shift: -';
              })()}
            </span>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="secondary" onClick={() => setShowSwapModal(true)} className="text-sm">
                🔄 Tukar Shift
              </Button>
              <Button size="sm" variant="outline" onClick={() => setShowInboxModal(true)} className="text-sm relative">
                📩 Inbox
                {inboxCount > 0 && (
                  <span className="absolute -top-1.5 -right-1.5 bg-red-500 text-white text-[10px] font-bold rounded-full w-4 h-4 flex items-center justify-center leading-none">
                    {inboxCount > 9 ? '9+' : inboxCount}
                  </span>
                )}
              </Button>
              <Button size="sm" variant="secondary" onClick={() => setShowOffDayModal(true)} className="bg-orange-100 text-orange-800 hover:bg-orange-200 text-sm">
                📅 Tukar Libur
              </Button>
              <Button size="sm" variant="outline" onClick={() => setShowOffDayInboxModal(true)} className="text-sm relative">
                🏖️ Inbox Libur
                {offDayInboxCount > 0 && (
                  <span className="absolute -top-1.5 -right-1.5 bg-orange-500 text-white text-[10px] font-bold rounded-full w-4 h-4 flex items-center justify-center leading-none">
                    {offDayInboxCount > 9 ? '9+' : offDayInboxCount}
                  </span>
                )}
              </Button>
            </div>
          </div>

          {todayData?.nextWeekChange && (
            <div className="w-full bg-blue-50 border-l-4 border-blue-500 p-4 rounded-r shadow-sm animate-fade-in-up">
              <div className="flex">
                <div className="flex-shrink-0">
                  <span className="text-xl">ℹ️</span>
                </div>
                <div className="ml-3">
                  <p className="text-sm text-blue-700">
                    <span className="font-bold">Info Perubahan Shift:</span> Mulai minggu depan ({new Date(todayData.nextWeekChange.dateOfChange).toLocaleDateString()}),
                    Anda akan masuk <strong>Shift {todayData.nextWeekChange.nextShift}</strong>.
                  </p>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Clock In/Out Section */}
      <Card className="p-8">
        <div className="text-center">
          <div className="mb-6">
            <p className="text-4xl font-bold text-gray-900 dark:text-white mb-2 font-mono">
              {currentTime.toLocaleTimeString('id-ID', {
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
              })}
            </p>
            <p className="text-gray-600 dark:text-gray-400">Waktu Saat Ini</p>
          </div>

          {/* Off Day Message - Replaces Camera/Buttons if it is an off day */}
          {todayData?.isOffDay ? (
            <div className="p-6 bg-orange-50 dark:bg-orange-900/20 rounded-xl border border-orange-200 dark:border-orange-800 text-center">
              <div className="mb-4">
                <span className="text-4xl">🏖️</span>
              </div>
              <h3 className="text-xl font-bold text-orange-800 dark:text-orange-200 mb-2">
                Selamat Berlibur!
              </h3>
              <p className="text-gray-600 dark:text-gray-300 mb-6">
                Hari ini adalah jadwal libur Anda. Nikmati waktu istirahat Anda!
              </p>
              <div className="flex justify-center gap-4">
                <Button
                  variant="outline"
                  onClick={() => setShowOffDayModal(true)}
                  className="border-orange-300 text-orange-700 hover:bg-orange-100"
                >
                  📅 Ajukan Tukar Libur
                </Button>
              </div>
            </div>
          ) : (todayData?.noSchedule || fetchError) ? (
            <div className="p-6 bg-yellow-50 dark:bg-yellow-900/20 rounded-xl border border-yellow-200 dark:border-yellow-800 text-center">
              <div className="mb-4">
                <span className="text-4xl">📋</span>
              </div>
              <h3 className="text-xl font-bold text-yellow-800 dark:text-yellow-200 mb-2">
                Belum Dijadwalkan
              </h3>
              <p className="text-gray-600 dark:text-gray-300">
                Anda tidak memiliki jadwal kerja untuk hari ini. Hubungi admin untuk mendaftarkan jadwal Anda.
              </p>
            </div>
          ) : (
            <>
              {/* Backup duty banner — shown above camera when user is covering for someone */}
              {todayData?.isBackup && (
                <div className="mb-4 p-3 bg-blue-50 dark:bg-blue-900/20 rounded-xl border border-blue-200 dark:border-blue-700 flex items-center gap-3">
                  <span className="text-2xl">🔄</span>
                  <div className="text-left">
                    <p className="text-sm font-semibold text-blue-800 dark:text-blue-200">
                      Kamu bertugas sebagai Backup hari ini
                      {todayData?.backupPositionName && (
                        <span> &mdash; Posisi: {todayData.backupPositionName}</span>
                      )}
                    </p>
                    <p className="text-xs text-blue-600 dark:text-blue-400">
                      Silakan lakukan absensi masuk seperti biasa.
                    </p>
                  </div>
                </div>
              )}

              {/* Absen masuk dicatat admin: tampilkan info, tidak minta absen masuk lagi */}
              {todayData?.clockInByAdmin && (
                <div className="mb-4 rounded-xl border border-green-200 bg-green-50 p-4 text-center dark:border-green-800 dark:bg-green-900/20">
                  <p className="font-semibold text-green-800 dark:text-green-200">Sudah diabsenkan oleh admin</p>
                  <p className="mt-1 text-sm text-green-700 dark:text-green-300">
                    Jam masuk: {formatTime(todayData.clockIn)}
                  </p>
                </div>
              )}

              {/* Camera Section */}
              <div className="mb-6 flex flex-col items-center">
                {!todayData?.clockOut && (todayData?.canClockIn || todayData?.canClockOut) ? (
                  <div className="relative w-full max-w-sm aspect-video bg-gray-100 dark:bg-gray-700 rounded-lg overflow-hidden border-2 border-dashed border-gray-300 dark:border-gray-600 mb-4">
                    <Webcam
                      audio={false}
                      ref={webcamRef}
                      screenshotFormat="image/jpeg"
                      className="w-full h-full object-cover"
                      videoConstraints={{ facingMode: "user" }}
                    />
                    <div className="absolute bottom-2 left-0 right-0 text-center">
                      <span className="text-xs text-white bg-black/50 px-2 py-1 rounded-full">
                        Pastikan wajah terlihat jelas
                      </span>
                    </div>
                  </div>
                ) : null}
              </div>

              <div className="flex items-center justify-center gap-4">
                {!todayData?.clockInByAdmin && (
                  <>
                    <Button
                      variant="primary"
                      size="lg"
                      onClick={handleClockIn}
                      disabled={!todayData?.canClockIn || actionLoading || !(faceDetected || bypassFaceDetection)}
                      loading={actionLoading}
                      className="min-w-[160px]"
                    >
                      <Camera className="w-5 h-5 mr-2" />
                      Masuk (Selfie)
                    </Button>

                    <div className="mt-2 flex items-center gap-2">
                      <input
                        type="checkbox"
                        id="bypassFace"
                        checked={bypassFaceDetection}
                        onChange={(e) => setBypassFaceDetection(e.target.checked)}
                      />
                      <label htmlFor="bypassFace" className="text-sm text-gray-600 dark:text-gray-400">
                        Aktifkan Absensi Manual (Tanpa Deteksi Wajah)
                      </label>
                    </div>
                  </>
                )}

                <Button
                  variant={todayData?.clockOut ? 'secondary' : 'primary'}
                  size="lg"
                  onClick={handleClockOut}
                  disabled={!todayData?.canClockOut || actionLoading || !(faceDetected || bypassFaceDetection)}
                  loading={actionLoading}
                  className="min-w-[160px]"
                >
                  <Camera className="w-5 h-5 mr-2" />
                  Pulang (Selfie)
                </Button>
              </div>

              {!faceDetected && !bypassFaceDetection && (todayData?.canClockIn || todayData?.canClockOut) && !loading && (
                <div className="mt-2 text-center text-red-500 text-sm font-medium animate-pulse bg-red-50 dark:bg-red-900/20 p-2 rounded-lg border border-red-100 dark:border-red-800">
                  ⚠️ Wajah tidak terdeteksi dengan jelas. <br />
                  Pastikan wajah terlihat penuh, pencahayaan cukup, dan tidak tertutup tangan/masker.
                </div>
              )}

              {todayData?.clockIn && (
                <div className="mt-6 p-4 bg-gray-50 dark:bg-gray-700/50 rounded-lg border border-gray-100 dark:border-gray-600">
                  <p className="text-gray-700 dark:text-gray-300">
                    Anda absen masuk pada <span className="font-semibold text-gray-900 dark:text-white">{formatTime(todayData.clockIn)}</span>
                    {todayData.clockOut && (
                      <>
                        {' '}dan absen pulang pada <span className="font-semibold text-gray-900 dark:text-white">{formatTime(todayData.clockOut)}</span>
                      </>
                    )}
                  </p>
                  {todayData.status && (
                    <div className="mt-2">
                      <Badge status={todayData.status}>
                        {formatStatus(todayData.status)}
                      </Badge>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </Card>

      {/* Upcoming Schedule Widget */}
      {upcomingSchedule.length > 0 && (
        <Card className="p-4 bg-gradient-to-r from-blue-50 to-indigo-50 dark:from-blue-900/20 dark:to-indigo-900/20 border-blue-100 dark:border-blue-800">
          <h3 className="text-lg font-bold text-gray-800 dark:text-gray-100 mb-3 flex items-center gap-2">
            <span className="bg-blue-100 dark:bg-blue-800 text-blue-600 dark:text-blue-200 p-1 rounded">📅</span>
            Jadwal 3 Hari Ke Depan
          </h3>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            {upcomingSchedule.map((schedule) => (
              <div key={schedule.date} className="bg-white dark:bg-gray-800 p-3 rounded-lg shadow-sm border border-gray-100 dark:border-gray-700 flex flex-col items-center text-center">
                <span className="text-xs uppercase font-bold text-gray-500 dark:text-gray-400 mb-1">
                  {new Date(schedule.date).toLocaleDateString('id-ID', { weekday: 'long', day: 'numeric', month: 'short' })}
                </span>

                {schedule.isOffDay ? (
                  <span className="text-red-600 dark:text-red-400 font-bold text-sm bg-red-50 dark:bg-red-900/20 px-2 py-1 rounded-full">
                    LIBUR
                  </span>
                ) : schedule.shift ? (
                  <>
                    <span className={`text-sm font-bold mb-1 ${schedule.shift.id === 1 ? 'text-blue-600' : 'text-orange-600'}`}>
                      {schedule.shift.name}
                    </span>
                    <span className="text-xs text-gray-500 dark:text-gray-400 bg-gray-100 dark:bg-gray-700 px-2 py-0.5 rounded">
                      {schedule.shift.startTime.slice(0, 5)} - {schedule.shift.endTime.slice(0, 5)}
                    </span>
                  </>
                ) : (
                  <span className="text-gray-400 italic text-xs">-</span>
                )}
              </div>
            ))}
          </div>
        </Card>
      )}

      {/* Stats Cards */}
      <div className="grid grid-cols-1 md:col-span-3 md:grid-cols-3 gap-6">
        <Card className="p-6">
          <div className="text-center">
            <p className="text-3xl font-bold text-primary-600">
              {monthlySummary?.summary?.totalWorkingDays || '-'}
            </p>
            <p className="text-gray-600 dark:text-gray-400 mt-1">Hari Kerja Bulan Ini</p>
          </div>
        </Card>

        <Card className="p-6">
          <div className="text-center">
            <p className="text-3xl font-bold text-emerald-600 dark:text-emerald-400">
              {monthlySummary?.summary?.validDays ?? 0}
            </p>
            <p className="text-gray-600 dark:text-gray-400 mt-1">Total Masuk</p>
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">Absen masuk + pulang lengkap</p>
          </div>
        </Card>

        <Card className="p-6">
          <div className="text-center">
            {(() => {
              const hadir = (monthlySummary?.summary?.presentDays || 0) +
                (monthlySummary?.summary?.lateDays || 0) +
                (monthlySummary?.summary?.halfDays || 0);
              const total = monthlySummary?.summary?.totalWorkingDays || 0;
              const pct = total > 0 ? Math.round((hadir / total) * 100) : null;
              return (
                <>
                  <p className="text-3xl font-bold text-green-600 dark:text-green-400">{hadir}</p>
                  <p className="text-gray-600 dark:text-gray-400 mt-1">Total Hadir</p>
                  {pct !== null && (
                    <div className="mt-2">
                      <div className="w-full bg-gray-200 dark:bg-gray-700 rounded-full h-1.5">
                        <div
                          className={`h-1.5 rounded-full transition-all ${pct >= 90 ? 'bg-green-500' : pct >= 75 ? 'bg-amber-500' : 'bg-red-500'}`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <p className={`text-xs font-semibold mt-1 ${pct >= 90 ? 'text-green-600' : pct >= 75 ? 'text-amber-600' : 'text-red-600'}`}>{pct}% kehadiran</p>
                    </div>
                  )}
                </>
              );
            })()}
          </div>
        </Card>

        <Card className="p-6">
          <div className="text-center">
            <p className="text-3xl font-bold text-amber-600 dark:text-amber-400">
              {monthlySummary?.summary?.lateDays || '0'}
            </p>
            <p className="text-gray-600 dark:text-gray-400 mt-1">Total Terlambat</p>
          </div>
        </Card>

        {/* Potongan Keterlambatan — menggantikan estimasi gaji */}
        <div className="md:col-span-3 lg:col-span-1">
          <LatePenaltyWidget compact />
        </div>

        {/* Leave Quota Card */}
        <Card className="p-6 border-l-4 border-indigo-500 md:col-span-3 lg:col-span-1">
          <div className="text-center">
            {leaveQuota ? (
              <>
                <p className="text-3xl font-bold text-indigo-600 dark:text-indigo-400">
                  {leaveQuota?.remaining ?? 0} / {leaveQuota?.quota ?? 4}
                </p>
                <p className="text-gray-600 dark:text-gray-400 mt-1">Sisa Jatah Libur</p>
                {/* Breakdown detail — only shown when at least 1 day used */}
                {leaveQuota.used > 0 && leaveQuota.breakdown && (
                  <div className="mt-2 text-xs text-gray-500 dark:text-gray-400 space-y-0.5">
                    {leaveQuota.breakdown.leaveDays > 0 && (
                      <p>📋 Cuti diajukan: <span className="font-medium">{leaveQuota.breakdown.leaveDays} hari</span></p>
                    )}
                    {leaveQuota.breakdown.offDays > 0 && (
                      <p>🏖️ Libur diambil: <span className="font-medium">{leaveQuota.breakdown.offDays} hari</span></p>
                    )}
                    {leaveQuota.breakdown.absentDays > 0 && (
                      <p>❌ Absen tercatat: <span className="font-medium">{leaveQuota.breakdown.absentDays} hari</span></p>
                    )}
                    {leaveQuota.breakdown.halfDays > 0 && (
                      <p>🕐 Setengah hari: <span className="font-medium">{leaveQuota.breakdown.halfDays} hari</span></p>
                    )}
                    {leaveQuota.breakdown.noShowDays > 0 && (
                      <p>⚠️ Tidak masuk: <span className="font-medium">{leaveQuota.breakdown.noShowDays} hari</span></p>
                    )}
                  </div>
                )}
              </>
            ) : (
              <div className="animate-pulse flex flex-col items-center">
                <div className="h-8 w-16 bg-gray-200 rounded mb-2"></div>
                <div className="h-4 w-24 bg-gray-200 rounded"></div>
              </div>
            )}
          </div>
        </Card>
      </div>

      {showSwapModal && (
        <SwapRequestModal
          onClose={() => setShowSwapModal(false)}
          onSuccess={() => {
            showSuccess('Permintaan terkirim. Cek status di inbox.');
          }}
        />
      )}

      {showInboxModal && (
        <SwapInboxModal
          onClose={() => {
            setShowInboxModal(false);
            fetchInboxCount(); // Refresh badge setelah modal ditutup
          }}
        />
      )}

      {showOffDayModal && (
        <OffDayRequestModal
          onClose={() => setShowOffDayModal(false)}
          onSuccess={() => {
            setShowOffDayModal(false);
          }}
        />
      )}

      {showOffDayInboxModal && (
        <OffDayInboxModal
          onClose={() => {
            setShowOffDayInboxModal(false);
            fetchInboxCount();
          }}
          onUpdate={fetchInboxCount}
        />
      )}
    </div>
  );
};

export default DashboardPage;

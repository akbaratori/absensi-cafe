-- Shift tetap per pegawai di roster. NULL = ikut rotasi (perilaku lama).
ALTER TABLE `position_rosters` ADD COLUMN `fixed_shift` INTEGER NULL;
ALTER TABLE `position_roster_months` ADD COLUMN `fixed_shift` INTEGER NULL;

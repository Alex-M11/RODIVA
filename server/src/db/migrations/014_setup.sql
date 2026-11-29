-- RODIVA · 014 · Робоча установка без демо-даних: місце господарства для мапи (майстер першого запуску).
ALTER TABLE farms ADD COLUMN center_lat double precision CHECK (center_lat IS NULL OR (center_lat BETWEEN -90 AND 90));
ALTER TABLE farms ADD COLUMN center_lon double precision CHECK (center_lon IS NULL OR (center_lon BETWEEN -180 AND 180));

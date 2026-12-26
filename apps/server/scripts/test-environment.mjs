// Mask inherited targets before tsx loads any server or fixture modules.
// Tests that exercise an external URL construct it from their own Unix socket.
process.env.MOTE_DATABASE_URL = '';
for (const key of ['PGHOST', 'PGHOSTADDR', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD',
  'PGPASSFILE', 'PGSERVICE', 'PGSERVICEFILE', 'PGOPTIONS']) delete process.env[key];

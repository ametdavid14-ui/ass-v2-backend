-- =====================================================================
--  ASS v2.0 · Avisos de turno (push) · Disparador diario
--  Pegar UNA vez en el SQL Editor de Supabase y ejecutar.
--  ES SEGURO EJECUTARLO VARIAS VECES: todo usa "if not exists" o
--  reemplaza lo anterior sin duplicar nada.
--
--  Qué hace: todos los días a las 8:00 a. m. (hora de Colombia) la base
--  llama al backend (POST /api/push/recordar), que envía el aviso del
--  turno del día siguiente. Esa llamada también despierta a Render.
--  No contiene ni guarda datos de pacientes: solo horarios de turno.
-- =====================================================================

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Tablas (el backend también las crea solo; aquí quedan iguales)
create table if not exists public.push_subs (
  endpoint   text primary key,
  usuario_id uuid not null references public.usuarios(id) on delete cascade,
  sub        jsonb not null,
  ua         text,
  created_at timestamptz default now()
);
create table if not exists public.app_secrets (name text primary key, value jsonb not null);
create table if not exists public.reminder_log (k text primary key, at timestamptz default now());

-- Solo el servidor (rol postgres del backend) puede leerlas: sin acceso desde la API pública
alter table public.push_subs    enable row level security;
alter table public.app_secrets  enable row level security;
alter table public.reminder_log enable row level security;
revoke all on public.push_subs, public.app_secrets, public.reminder_log from anon, authenticated;

-- Secreto del cron (texto JSON, sin guiones). Si ya existe no se cambia.
insert into public.app_secrets (name, value)
values ('cron', to_jsonb(replace(gen_random_uuid()::text, '-', '')))
on conflict (name) do nothing;

-- Quitar la programación anterior (si existe) y crearla de nuevo
do $$
begin
  if exists (select 1 from cron.job where jobname = 'ass-avisos-turno') then
    perform cron.unschedule('ass-avisos-turno');
  end if;
end $$;

-- 13:00 UTC = 8:00 a. m. Colombia (UTC-5, sin horario de verano)
select cron.schedule(
  'ass-avisos-turno',
  '0 13 * * *',
  $job$
  select net.http_post(
    url := 'https://ass-v2-backend.onrender.com/api/push/recordar',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-key', (select value #>> '{}' from public.app_secrets where name = 'cron')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $job$
);

-- Verificación (opcional): debe mostrar 1 fila con jobname = ass-avisos-turno
select jobid, jobname, schedule, active from cron.job where jobname = 'ass-avisos-turno';

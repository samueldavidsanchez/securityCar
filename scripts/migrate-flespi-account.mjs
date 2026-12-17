#!/usr/bin/env node
/**
 * Migra los datos de Supabase a una cuenta NUEVA de Flespi.
 *
 * Los ids de Flespi (devices, geocercas, calculators) son de cada cuenta: al
 * cambiar de cuenta, todo lo que guardamos con ids de la cuenta anterior apunta
 * a la nada. Este script:
 *
 *   1. Re-mapea `devices.flespi_device_id` buscando cada IMEI (ident) en la
 *      cuenta nueva. Los equipos deben estar ya dados de alta allí.
 *   2. (opcional, --clone-trips-calc <id>) Copia la configuración del
 *      calculator de viajes de la cuenta vieja a la nueva y muestra el id nuevo
 *      para FLESPI_TRIPS_CALC_ID.
 *   3. Asigna los equipos al calculator de viajes (FLESPI_TRIPS_CALC_ID o el
 *      recién clonado).
 *   4. Re-crea cada geocerca en la cuenta nueva (name = nuestro uuid, igual que
 *      la app), la vincula al equipo y al calculator de geocercas, y guarda el
 *      nuevo `flespi_geofence_id`.
 *   5. Asigna al calculator de ignición los equipos donde alguien activó la
 *      alerta de encendido/apagado.
 *
 * POR DEFECTO SOLO SIMULA (no escribe nada). Agrega --apply para ejecutar.
 *
 * Uso:
 *   node scripts/migrate-flespi-account.mjs                      # simulación
 *   node scripts/migrate-flespi-account.mjs --apply
 *   node scripts/migrate-flespi-account.mjs --apply --clone-trips-calc <id viejo>
 *
 * Variables de entorno:
 *   NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY   (requeridas)
 *   FLESPI_TOKEN               token de la cuenta NUEVA    (requerida)
 *   OLD_FLESPI_TOKEN           token de la cuenta vieja    (solo con --clone-trips-calc)
 *   FLESPI_TRIPS_CALC_ID       calculator de viajes en la cuenta nueva (si no clonas)
 *   FLESPI_GEOFENCE_CALC_ID    de setup-flespi-alerts.mjs (corrido con el token nuevo)
 *   FLESPI_IGNITION_CALC_ID    ídem
 *
 * Es idempotente en lo posible: un equipo ya re-mapeado se salta, y una
 * geocerca cuyo id ya existe en la cuenta nueva no se duplica.
 */
import { createClient } from '@supabase/supabase-js'

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue
    const key = argv[i].slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) args[key] = true
    else args[key] = argv[++i]
  }
  return args
}

const args = parseArgs(process.argv.slice(2))
const APPLY = args.apply === true
const env = process.env

function flespiClient(token) {
  return async function flespi(path, { method = 'GET', body } = {}) {
    const res = await fetch(`https://flespi.io${path}`, {
      method,
      headers: { Authorization: `FlespiToken ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const json = await res.json().catch(() => ({}))
    if (!res.ok || json.errors?.length) {
      throw new Error(`Flespi ${method} ${path} ${res.status}: ${JSON.stringify(json.errors ?? json)}`)
    }
    return json.result ?? []
  }
}

/** Misma conversión que toFlespiGeometry en apps/web/lib/flespi/client.ts. */
function toFlespiGeometry(shape, geometry) {
  if (shape === 'circle') {
    return {
      type: 'circle',
      center: { lat: geometry.center.lat, lon: geometry.center.lng },
      radius: geometry.radius_m / 1000,
    }
  }
  return { type: 'polygon', path: geometry.points.map(p => ({ lat: p.lat, lon: p.lng })) }
}

function require_(names) {
  const missing = names.filter(n => !env[n])
  if (missing.length) {
    console.error(`Error: faltan variables de entorno: ${missing.join(', ')}`)
    process.exit(1)
  }
}

async function main() {
  require_(['NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'FLESPI_TOKEN'])
  if (args['clone-trips-calc']) require_(['OLD_FLESPI_TOKEN'])

  const flespi = flespiClient(env.FLESPI_TOKEN)
  const db = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
  })

  console.log(APPLY ? '== MODO APLICAR: se escribirán cambios ==\n' : '== SIMULACIÓN (usa --apply para ejecutar) ==\n')

  // ─── 1. Equipos ────────────────────────────────────────────
  const { data: devices, error: devErr } = await db
    .from('devices')
    .select('id, imei, flespi_device_id')
    .order('imei')
  if (devErr) throw devErr

  const flespiDevices = await flespi('/gw/devices/all?fields=id,name,configuration')
  const byIdent = new Map(
    flespiDevices.map(d => [String(d.configuration?.ident ?? '').trim(), d])
  )

  console.log(`1) Equipos: ${devices.length} en Supabase, ${flespiDevices.length} en la cuenta nueva`)
  const missing = []
  for (const dev of devices) {
    const target = byIdent.get(dev.imei)
    if (!target) {
      missing.push(dev.imei)
      console.log(`   ✗ ${dev.imei}: no existe en la cuenta nueva (sigue con #${dev.flespi_device_id})`)
      continue
    }
    if (target.id === dev.flespi_device_id) {
      console.log(`   = ${dev.imei}: ya apunta a #${target.id}`)
      continue
    }
    console.log(`   → ${dev.imei}: #${dev.flespi_device_id} → #${target.id} (${target.name ?? 'sin nombre'})`)
    if (APPLY) {
      const { error } = await db
        .from('devices')
        .update({ flespi_device_id: target.id })
        .eq('id', dev.id)
      if (error) console.log(`     ERROR al actualizar: ${error.message}`)
      else dev.flespi_device_id = target.id
    } else {
      dev.flespi_device_id = target.id
    }
  }
  if (missing.length) {
    console.log(
      `\n   ${missing.length} equipo(s) sin alta en la cuenta nueva. Dalos de alta (ident = IMEI)\n` +
        '   y vuelve a correr el script. Sus vehículos no tendrán telemetría hasta entonces.'
    )
  }
  const migrated = devices.filter(d => byIdent.get(d.imei))
  const flespiIdByDeviceRow = new Map(migrated.map(d => [d.id, d.flespi_device_id]))

  // ─── 2. Calculator de viajes ──────────────────────────────
  let tripsCalcId = env.FLESPI_TRIPS_CALC_ID
  const oldTripsCalc = args['clone-trips-calc']
  if (oldTripsCalc) {
    const old = flespiClient(env.OLD_FLESPI_TOKEN)
    const [calc] = await old(`/gw/calcs/${oldTripsCalc}`)
    if (!calc) throw new Error(`No existe el calculator ${oldTripsCalc} en la cuenta vieja`)
    const { id: _id, cid: _cid, ...config } = calc
    console.log(`\n2) Clonando calculator de viajes #${oldTripsCalc} ("${calc.name}")`)
    if (APPLY) {
      const [created] = await flespi('/gw/calcs', { method: 'POST', body: [config] })
      tripsCalcId = String(created.id)
      console.log(`   ✓ creado #${tripsCalcId} → carga FLESPI_TRIPS_CALC_ID=${tripsCalcId} en Vercel`)
    } else {
      console.log('   (simulación) se crearía en la cuenta nueva')
    }
  } else {
    console.log(`\n2) Calculator de viajes: ${tripsCalcId ? `#${tripsCalcId}` : 'FLESPI_TRIPS_CALC_ID no definido — se omite'}`)
  }

  // ─── 3. Equipos → calculator de viajes ────────────────────
  if (tripsCalcId) {
    console.log(`\n3) Asignando ${migrated.length} equipo(s) al calculator de viajes #${tripsCalcId}`)
    for (const d of migrated) {
      if (APPLY) await flespi(`/gw/calcs/${tripsCalcId}/devices/${d.flespi_device_id}`, { method: 'POST' })
      console.log(`   ✓ #${d.flespi_device_id}`)
    }
  } else {
    console.log('\n3) Sin calculator de viajes: se omite la asignación')
  }

  // ─── 4. Geocercas ─────────────────────────────────────────
  const { data: fences, error: fenceErr } = await db
    .from('geofences')
    .select('id, name, shape, geometry, flespi_geofence_id, vehicle:vehicles!inner(device_id, deleted_at)')
    .is('vehicle.deleted_at', null)
  if (fenceErr) throw fenceErr

  const existingFences = await flespi('/gw/geofences/all?fields=id,name')
  const fenceIdByName = new Map(existingFences.map(f => [f.name, f.id]))
  const geofenceCalc = env.FLESPI_GEOFENCE_CALC_ID

  console.log(`\n4) Geocercas: ${fences.length}${geofenceCalc ? '' : ' (FLESPI_GEOFENCE_CALC_ID no definido: se crean pero no dispararán)'}`)
  for (const fence of fences) {
    const deviceId = flespiIdByDeviceRow.get(fence.vehicle.device_id)
    if (!deviceId) {
      console.log(`   ✗ "${fence.name}": su equipo no está en la cuenta nueva, se omite`)
      continue
    }
    let newId = fenceIdByName.get(fence.id)
    if (newId) {
      console.log(`   = "${fence.name}": ya existe en la cuenta nueva (#${newId})`)
    } else if (APPLY) {
      const [created] = await flespi('/gw/geofences', {
        method: 'POST',
        body: [{ name: fence.id, geometry: toFlespiGeometry(fence.shape, fence.geometry) }],
      })
      newId = created.id
      console.log(`   ✓ "${fence.name}": creada #${newId}`)
    } else {
      console.log(`   → "${fence.name}": se crearía y se vincularía al equipo #${deviceId}`)
      continue
    }
    if (APPLY) {
      await flespi(`/gw/devices/${deviceId}/geofences/${newId}`, { method: 'POST' })
      if (geofenceCalc) await flespi(`/gw/calcs/${geofenceCalc}/devices/${deviceId}`, { method: 'POST' })
      if (fence.flespi_geofence_id !== newId) {
        const { error } = await db.from('geofences').update({ flespi_geofence_id: newId }).eq('id', fence.id)
        if (error) console.log(`     ERROR al guardar el id: ${error.message}`)
      }
    }
  }

  // ─── 5. Ignición ──────────────────────────────────────────
  const ignitionCalc = env.FLESPI_IGNITION_CALC_ID
  const { data: ignition, error: ignErr } = await db
    .from('notification_settings')
    .select('vehicle:vehicles!inner(device_id, deleted_at)')
    .in('event_type', ['ignition_on', 'ignition_off'])
    .eq('enabled', true)
    .is('vehicle.deleted_at', null)
  if (ignErr) throw ignErr

  const ignitionDevices = [
    ...new Set(ignition.map(r => flespiIdByDeviceRow.get(r.vehicle.device_id)).filter(Boolean)),
  ]
  console.log(`\n5) Alertas de encendido activas en ${ignitionDevices.length} equipo(s)`)
  if (ignitionDevices.length && !ignitionCalc) {
    console.log('   FLESPI_IGNITION_CALC_ID no definido: se omite')
  } else {
    for (const id of ignitionDevices) {
      if (APPLY) await flespi(`/gw/calcs/${ignitionCalc}/devices/${id}`, { method: 'POST' })
      console.log(`   ✓ #${id}`)
    }
  }

  console.log(APPLY ? '\nListo.' : '\nSimulación terminada. Revisa y vuelve a correr con --apply.')
}

main().catch(err => {
  console.error(err.message ?? err)
  process.exit(1)
})

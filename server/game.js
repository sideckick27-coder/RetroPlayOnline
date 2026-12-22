const crypto = require("crypto");
const db = require("./db");

const HEROES = ["max", "luna", "dante", "rocco", "sergio"];

async function initGame() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS player_game_progress (
      user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      unlocked_level SMALLINT NOT NULL DEFAULT 1 CHECK (unlocked_level BETWEEN 1 AND 5),
      xp INTEGER NOT NULL DEFAULT 0 CHECK (xp BETWEEN 0 AND 1000000),
      selected_hero VARCHAR(20) NOT NULL DEFAULT 'max',
      completed_scenarios JSONB NOT NULL DEFAULT '[]'::jsonb,
      unlocked_skills JSONB NOT NULL DEFAULT '[]'::jsonb,
      clues JSONB NOT NULL DEFAULT '[]'::jsonb,
      stats JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.query(`
    ALTER TABLE player_game_progress
    ADD COLUMN IF NOT EXISTS hero_confirmed BOOLEAN NOT NULL DEFAULT FALSE
  `);
  console.log("Progreso de Amigoverso preparado");
}

async function getProgress(userId) {
  await db.query(`
    INSERT INTO player_game_progress (user_id)
    VALUES ($1)
    ON CONFLICT (user_id) DO NOTHING
  `, [userId]);

  const result = await db.query(`
    SELECT * FROM player_game_progress
    WHERE user_id = $1
  `, [userId]);

  return result.rows[0];
}


function getIceUnlockedScene(progress) {
  const stats = progress && progress.stats && typeof progress.stats === "object"
    ? progress.stats : {};
  const completed = Array.isArray(stats.iceCombatCompletedScenes)
    ? stats.iceCombatCompletedScenes : [];

  let unlocked = 0;
  while (completed.includes(unlocked) && unlocked < 3) unlocked++;
  return unlocked;
}

async function saveIceProgress(userId, scene, answerIndex) {
  const answers = [1, 0, 1, 2];
  const rewards = [25, 35, 45, 60];

  if (!Number.isInteger(scene) || scene < 0 || scene > 3 ||
      !Number.isInteger(answerIndex) || answerIndex < 0 || answerIndex > 2) {
    throw new Error("Respuesta del Reino de Hielo no válida.");
  }

  if (answerIndex !== answers[scene]) {
    throw new Error("La respuesta no es correcta.");
  }

  const client = await db.connect();

  try {
    await client.query("BEGIN");

    await client.query(`
      INSERT INTO player_game_progress (user_id)
      VALUES ($1)
      ON CONFLICT (user_id) DO NOTHING
    `, [userId]);

    const locked = await client.query(`
      SELECT * FROM player_game_progress
      WHERE user_id = $1
      FOR UPDATE
    `, [userId]);

    const progress = locked.rows[0];
    const completed = Array.isArray(progress.completed_scenarios)
      ? progress.completed_scenarios : [];

    const iceCompleted = completed
      .filter(value => typeof value === "string" && /^ice:[0-3]$/.test(value))
      .map(value => Number(value.slice(4)));

    if (iceCompleted.includes(scene)) {
      throw new Error("Este misterio ya fue resuelto.");
    }
    if (scene > getIceUnlockedScene(progress)) {
      throw new Error("Primero tenés que desbloquear este escenario.");
    }

    const updated = [...new Set([...completed, "ice:" + scene])];

    const result = await client.query(`
      UPDATE player_game_progress
      SET completed_scenarios = $2::jsonb,
          xp = LEAST(1000000, xp + $3),
          updated_at = NOW()
      WHERE user_id = $1
      RETURNING *
    `, [userId, JSON.stringify(updated), rewards[scene]]);

    await client.query("COMMIT");
    const savedProgress = result.rows[0];

    return {
      progress: savedProgress,
      completedScenes: [...iceCompleted, scene],
      iceUnlockedScene: getIceUnlockedScene(savedProgress),
      reward: rewards[scene]
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function awardIceCombatXp(userId, scene, defeated, victoryId) {
  if (typeof victoryId !== "string" || !/^[a-zA-Z0-9-]{16,80}$/.test(victoryId)) {
    throw new Error("Identificador de victoria no válido.");
  }
  if (!Number.isInteger(scene) || scene < 0 || scene > 3 || defeated !== 3 + scene) {
    throw new Error("Resultado del combate no válido.");
  }

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query(`
      INSERT INTO player_game_progress (user_id)
      VALUES ($1) ON CONFLICT (user_id) DO NOTHING
    `, [userId]);

    const locked = await client.query(`
      SELECT * FROM player_game_progress WHERE user_id = $1 FOR UPDATE
    `, [userId]);

    const progress = locked.rows[0];


    const stats = progress.stats && typeof progress.stats === "object"
      ? progress.stats : {};
    const victories = Array.isArray(stats.iceCombatVictoryIds)
      ? stats.iceCombatVictoryIds : [];

    if (victories.includes(victoryId)) {
      await client.query("COMMIT");
      return {
        progress,
        reward: 0,
        duplicate: true,
        iceUnlockedScene: getIceUnlockedScene(progress)
      };
    }

    const now = Date.now();
    const last = Number(stats.iceLastCombatAt) || 0;
    if (now - last < 15000) {
      throw new Error("Esperá unos segundos antes de reclamar otra victoria.");
    }

    const reward = defeated * 10 + 15;
    const completed = Array.isArray(stats.iceCombatCompletedScenes)
      ? stats.iceCombatCompletedScenes : [];
    const updatedStats = {
      ...stats,
      iceLastCombatAt: now,
      iceCombatVictoryIds: [...victories.slice(-199), victoryId],
      iceCombatCompletedScenes: [...new Set([...completed, scene])]
    };

    const result = await client.query(`
      UPDATE player_game_progress
      SET xp = LEAST(1000000, xp + $2),
          stats = $3::jsonb,
          updated_at = NOW()
      WHERE user_id = $1 RETURNING *
    `, [userId, reward, JSON.stringify(updatedStats)]);

    await client.query("COMMIT");
    return {
      progress: result.rows[0],
      reward,
      iceUnlockedScene: getIceUnlockedScene(result.rows[0])
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function unlockIceNextWithCode(userId, code) {
  const configuredCode = process.env.ICE_EVENT_CODE;
  if (!configuredCode) throw new Error("El código del evento del Reino de Hielo todavía no está configurado.");
  if (typeof code !== "string" || code.length > 100) throw new Error("Código del evento no válido.");
  const expected = Buffer.from(configuredCode);
  const received = Buffer.from(code.trim());
  if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
    throw new Error("El código del evento es incorrecto.");
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query(`
      INSERT INTO player_game_progress (user_id)
      VALUES ($1) ON CONFLICT (user_id) DO NOTHING
    `, [userId]);
    const locked = await client.query(`
      SELECT * FROM player_game_progress WHERE user_id = $1 FOR UPDATE
    `, [userId]);
    const progress = locked.rows[0];
    const current = getIceUnlockedScene(progress);
    if (current >= 3) throw new Error("Ya desbloqueaste todos los escenarios del Reino de Hielo.");
    const stats = progress.stats && typeof progress.stats === "object" ? progress.stats : {};
    const updatedStats = { ...stats, iceEventUnlocked: current + 1 };
    const result = await client.query(`
      UPDATE player_game_progress SET stats = $2::jsonb, updated_at = NOW()
      WHERE user_id = $1 RETURNING *
    `, [userId, JSON.stringify(updatedStats)]);
    await client.query("COMMIT");
    return { progress: result.rows[0], iceUnlockedScene: getIceUnlockedScene(result.rows[0]) };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function selectHero(userId, hero, confirm = false) {
  if (typeof hero !== "string" || !HEROES.includes(hero)) {
    throw new Error("Héroe no válido.");
  }

  const result = await db.query(`
    INSERT INTO player_game_progress (user_id, selected_hero, hero_confirmed)
    VALUES ($1, $2, $3)
    ON CONFLICT (user_id) DO UPDATE
      SET selected_hero = EXCLUDED.selected_hero,
          hero_confirmed = player_game_progress.hero_confirmed OR EXCLUDED.hero_confirmed,
          updated_at = NOW()
      WHERE NOT player_game_progress.hero_confirmed
         OR player_game_progress.selected_hero = EXCLUDED.selected_hero
    RETURNING *
  `, [userId, hero, confirm === true]);

  if (!result.rows[0]) {
    throw new Error("Tu héroe ya fue confirmado y no se puede cambiar.");
  }

  return result.rows[0];
}

async function unlockLevel2(userId, code) {
  const configuredCode = process.env.GAME_LEVEL2_CODE || "1473";

  if (!configuredCode) {
    throw new Error("El código de acceso al Nivel 2 todavía no está configurado.");
  }

  if (typeof code !== "string" || code.length > 100) {
    throw new Error("Código de acceso no válido.");
  }

  const expected = Buffer.from(configuredCode);
  const received = Buffer.from(code.trim());

  if (
    expected.length !== received.length ||
    !crypto.timingSafeEqual(expected, received)
  ) {
    throw new Error("El código del Nivel 2 es incorrecto.");
  }

  const result = await db.query(`
    INSERT INTO player_game_progress (user_id, unlocked_level)
    VALUES ($1, 2)
    ON CONFLICT (user_id) DO UPDATE
      SET unlocked_level = GREATEST(player_game_progress.unlocked_level, 2),
          updated_at = NOW()
    RETURNING *
  `, [userId]);

  return result.rows[0];
}

module.exports = {
  initGame,
  getProgress,
  saveIceProgress,
  awardIceCombatXp,
  unlockIceNextWithCode,
  selectHero,
  unlockLevel2
};

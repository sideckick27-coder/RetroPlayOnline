"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");

function loadAmicoins(fakeDb) {
  const filename = path.resolve(__dirname, "amicoins.js");
  const loaded = new Module(filename, module);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(__dirname);
  loaded.require = (request) =>
    request === "./db" ? fakeDb : Module.prototype.require.call(loaded, request);
  loaded._compile(require("node:fs").readFileSync(filename, "utf8"), filename);
  return loaded.exports;
}

function createFakeDb() {
  const state = {
    accounts: new Set([1]),
    balances: new Map([[1, 100]]),
    movements: [],
    connected: 0,
    released: 0,
    committed: 0,
    rolledBack: 0,
    failOn: null
  };

  const db = {
    async query(sql, params = []) {
      if (/SELECT balance FROM user_wallets/.test(sql)) {
        const balance = state.balances.get(Number(params[0]));
        return { rows: balance === undefined ? [] : [{ balance }] };
      }
      if (/FROM amicoins_transactions/.test(sql)) {
        return {
          rows: state.movements
            .filter((m) => m.user_id === Number(params[0]))
            .slice(0, Number(params[1]))
        };
      }
      return { rows: [] };
    },

    async connect() {
      state.connected++;
      const pending = [];
      let inTransaction = false;

      return {
        async query(sql, params = []) {
          if (state.failOn && sql.includes(state.failOn)) {
            throw new Error("Fallo simulado de base de datos");
          }

          if (sql === "BEGIN") {
            inTransaction = true;
            return { rows: [] };
          }
          if (sql === "COMMIT") {
            for (const action of pending) action();
            inTransaction = false;
            state.committed++;
            return { rows: [] };
          }
          if (sql === "ROLLBACK") {
            pending.length = 0;
            inTransaction = false;
            state.rolledBack++;
            return { rows: [] };
          }
          if (/SELECT id FROM users/.test(sql)) {
            return {
              rows: state.accounts.has(Number(params[0])) ? [{ id: Number(params[0]) }] : []
            };
          }
          if (/SELECT pg_advisory_xact_lock/.test(sql)) {
            return { rows: [] };
          }
          if (/SELECT id FROM amicoins_transactions/.test(sql)) {
            return {
              rows: state.movements.some((m) => m.idempotency_key === params[0])
                ? [{ id: 1 }] : []
            };
          }
          if (/INSERT INTO user_wallets/.test(sql)) {
            const id = Number(params[0]);
            if (!state.balances.has(id)) {
              pending.push(() => state.balances.set(id, 0));
            }
            return { rows: [] };
          }
          if (/SELECT balance FROM user_wallets/.test(sql)) {
            const balance = state.balances.get(Number(params[0])) ?? 0;
            return { rows: [{ balance }] };
          }
          if (/UPDATE user_wallets/.test(sql)) {
            pending.push(() => state.balances.set(Number(params[0]), Number(params[1])));
            return { rows: [] };
          }
          if (/INSERT INTO amicoins_transactions/.test(sql)) {
            const movement = {
              id: state.movements.length + 1,
              user_id: Number(params[0]),
              amount: Number(params[1]),
              type: params[2],
              reference: params[3],
              idempotency_key: params[4],
              metadata: JSON.parse(params[5]),
              created_at: new Date()
            };
            pending.push(() => state.movements.push(movement));
            return { rows: [movement] };
          }
          return { rows: [] };
        },
        release() {
          state.released++;
        }
      };
    }
  };

  return { db, state };
}

test("rechaza importes cero, fraccionarios y fuera del rango seguro sin conectar", async () => {
  const { db, state } = createFakeDb();
  const { applyMovement } = loadAmicoins(db);

  for (const amount of [0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(
      applyMovement({ userId: 1, amount, type: "game_win", idempotencyKey: "test-key-001" })
    );
  }
  assert.equal(state.connected, 0);
});

test("rechaza usuario, tipo, referencia, metadatos y clave inválidos", async () => {
  const { db, state } = createFakeDb();
  const { applyMovement } = loadAmicoins(db);
  const base = { userId: 1, amount: 10, type: "game_win", idempotencyKey: "test-key-002" };

  for (const data of [
    { userId: 0 },
    { type: "tipo_desconocido" },
    { reference: "x".repeat(101) },
    { metadata: null },
    { metadata: [] },
    { metadata: { dato: 1n } },
    { idempotencyKey: "corta" },
    { idempotencyKey: "x".repeat(121) }
  ]) {
    await assert.rejects(applyMovement({ ...base, ...data }));
  }
  assert.equal(state.connected, 0);
});

test("rechaza cuentas inexistentes y revierte la transacción", async () => {
  const { db, state } = createFakeDb();
  const { applyMovement } = loadAmicoins(db);

  await assert.rejects(
    applyMovement({ userId: 999, amount: 10, type: "game_win", idempotencyKey: "test-key-003" }),
    /no existe/
  );

  assert.equal(state.rolledBack, 1);
  assert.equal(state.released, 1);
  assert.equal(state.movements.length, 0);
});

test("acredita Amicoins y actualiza el saldo correctamente", async () => {
  const { db, state } = createFakeDb();
  const { applyMovement } = loadAmicoins(db);

  const result = await applyMovement({
    userId: 1,
    amount: 50,
    type: "game_win",
    reference: "partida-1",
    idempotencyKey: "test-key-004",
    metadata: { motivo: "victoria" }
  });

  assert.equal(result.balance, 150);
  assert.equal(state.balances.get(1), 150);
  assert.equal(state.movements.length, 1);
  assert.equal(state.movements[0].amount, 50);
  assert.equal(state.committed, 1);
  assert.equal(state.released, 1);
});

test("impide dejar el saldo negativo", async () => {
  const { db, state } = createFakeDb();
  const { applyMovement } = loadAmicoins(db);

  await assert.rejects(
    applyMovement({ userId: 1, amount: -101, type: "game_bet", idempotencyKey: "test-key-005" }),
    /insuficiente/
  );

  assert.equal(state.balances.get(1), 100);
  assert.equal(state.movements.length, 0);
  assert.equal(state.rolledBack, 1);
});

test("rechaza una clave de idempotencia ya utilizada", async () => {
  const { db, state } = createFakeDb();
  const { applyMovement } = loadAmicoins(db);
  const options = { userId: 1, amount: 10, type: "game_win", idempotencyKey: "test-key-006" };

  await applyMovement(options);
  await assert.rejects(applyMovement(options), /ya fue procesada/);

  assert.equal(state.balances.get(1), 110);
  assert.equal(state.movements.length, 1);
  assert.equal(state.rolledBack, 1);
});

test("revierte los cambios ante un error al insertar el movimiento", async () => {
  const { db, state } = createFakeDb();
  const { applyMovement } = loadAmicoins(db);
  state.failOn = "INSERT INTO amicoins_transactions";

  await assert.rejects(
    applyMovement({ userId: 1, amount: 20, type: "game_win", idempotencyKey: "test-key-007" }),
    /Fallo simulado/
  );

  assert.equal(state.balances.get(1), 100);
  assert.equal(state.movements.length, 0);
  assert.equal(state.rolledBack, 1);
  assert.equal(state.released, 1);
});

test("consulta el saldo y limita el historial", async () => {
  const { db } = createFakeDb();
  const { getBalance, getHistory } = loadAmicoins(db);

  assert.equal(await getBalance(1), 100);
  assert.deepEqual(await getHistory(1, 500), []);
});

test("rechaza una billetera inexistente al consultar el saldo", async () => {
  const { db } = createFakeDb();
  const { getBalance } = loadAmicoins(db);

  await assert.rejects(getBalance(999), /No se encontró la billetera/);
});

test("inicializa el índice único de idempotencia", async () => {
  const queries = [];
  const fakeDb = {
    async query(sql) {
      queries.push(sql);
      return { rows: [] };
    }
  };
  const { initAmicoins } = loadAmicoins(fakeDb);

  await initAmicoins();

  assert.ok(queries.some((sql) =>
    /CREATE UNIQUE INDEX IF NOT EXISTS[\s\S]*idx_amicoins_transactions_idempotency_key_unique/.test(sql)
  ));
  assert.ok(queries.some((sql) => /INSERT INTO user_wallets/.test(sql)));
});

test("detiene la inicialización si encuentra claves duplicadas", async () => {
  const queries = [];
  const fakeDb = {
    async query(sql) {
      queries.push(sql);
      if (/DO \$\$/.test(sql)) {
        throw new Error("Hay claves de idempotencia duplicadas");
      }
      return { rows: [] };
    }
  };
  const { initAmicoins } = loadAmicoins(fakeDb);

  await assert.rejects(initAmicoins(), /claves de idempotencia duplicadas/);
  assert.ok(queries.some((sql) => /DO \$\$/.test(sql)));
  assert.equal(
    queries.some((sql) => /INSERT INTO user_wallets/.test(sql)),
    false
  );
});

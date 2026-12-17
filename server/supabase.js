async function checkSupabase() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY;
  const bucket = "Amigoverso-media";

  if (!url || !key) {
    console.error("SUPABASE: faltan variables de entorno.");
    return;
  }

  try {
    const response = await fetch(
      `${url.replace(/\/$/, "")}/storage/v1/bucket`,
      {
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`
        }
      }
    );

    if (!response.ok) {
      console.error("SUPABASE: error de conexión. HTTP", response.status);
      return;
    }

    const buckets = await response.json();
    const exists = Array.isArray(buckets) &&
      buckets.some(item => item.name === bucket);

    console.log(
      exists
        ? "SUPABASE: conexión correcta. Bucket Amigoverso-media encontrado."
        : "SUPABASE: conectado, pero no se encontró Amigoverso-media."
    );
  } catch (err) {
    console.error("SUPABASE: no se pudo conectar:", err.message);
  }
}

module.exports = { checkSupabase };

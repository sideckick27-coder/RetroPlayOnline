# RetroPlay Online — prototipo 0.1

## Qué incluye
- Proyecto Android nativo con una actividad WebView.
- Interfaz HTML integrada en el APK.
- Servidor Node.js con WebSocket para crear salas privadas de dos jugadores.
- Códigos de invitación de seis caracteres.
- Selección visual de las ocho consolas objetivo.

## Qué NO incluye todavía
- No ejecuta ROMs ni incorpora núcleos/emuladores.
- No sincroniza estados, botones ni audio de un juego.
- No tiene NAT traversal/relay de gameplay.
- La lista de consolas es la hoja de ruta, no compatibilidad ya implementada.

## Servidor de salas
Requiere Node.js 18 o superior y un host público que permita WebSocket seguro (WSS).

En `server/`:
```bash
npm install
npm start
```
El servidor escucha en `PORT` (por defecto 8080). Para usarlo desde Internet, colócalo detrás de un proxy TLS o plataforma que proporcione `wss://`. No expongas un servidor de producción sin autenticación, límites de conexiones y protección contra abuso.

Luego coloca la URL pública `wss://...` en el campo de servidor de la app. Ambos jugadores deben usar la misma URL.

## Compilar APK
Abre esta carpeta como proyecto en Android Studio, instala Android SDK 35 y usa:
- Build > Build Bundle(s) / APK(s) > Build APK(s)

O desde un equipo con Gradle y Android SDK configurados:
```bash
gradle assembleDebug
```
El APK de depuración aparecerá en `app/build/outputs/apk/debug/`.

## Próximas etapas
1. Publicar el servidor de salas con WSS.
2. Añadir autenticación, reconexión y pruebas entre redes/países.
3. Elegir e integrar motores nativos por consola, respetando sus licencias.
4. Implementar sincronización de juego o rollback/relay según cada motor.
5. Añadir gestión de ROMs locales, guardados y mandos Bluetooth.

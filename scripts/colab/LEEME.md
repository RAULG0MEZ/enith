# Entrenar la palabra "Oye Enith" 🎙️

Esto crea el archivo `oye_enith.onnx` que sube en **Ajustes de Enith** para que se active al decir **"Oye Enith"**.

## ⚠️ Lo primero (importante)
Un solo audio NO sirve para entrenar la palabra. El entrenador (openWakeWord)
**genera miles de voces sintéticas** de "oye enith" automáticamente. Tu grabación es
**opcional** y solo afina el resultado. Por eso usamos el entrenador oficial: su `.onnx`
encaja exacto en el pipeline que Enith ya tiene (melspectrogram → embedding 96 → modelo).

## Pasos
1. Entra a **https://colab.research.google.com** (con tu cuenta de Google, gratis).
2. **Archivo → Subir notebook** → sube `entrenar_oye_enith.ipynb` (está en esta misma carpeta).
3. **Entorno de ejecución → Cambiar tipo de entorno → GPU (T4)**.
4. **Entorno de ejecución → Ejecutar todas**. Tarda ~30–60 min.
5. Al final se descarga **`oye_enith.onnx`** a tu Mac.
6. En **Enith → Ajustes → palabra de activación**: modelo = **custom**, sube `oye_enith.onnx`.
7. Avísame y **lo verifico** aquí (corro tu .onnx contra el pipeline de Enith para confirmar
   que detecta antes de que lo uses en serio, como ya validamos alexa/hey_mycroft).

## (Opcional) Tu audio / grabaciones
- Mejor que un solo clip: **15–30 grabaciones cortas** tuyas diciendo "oye enith"
  (1–2 s cada una, voz normal/rápida/lejos).
- En Colab, súbelas a la carpeta `mis_grabaciones/` (celda 5 del notebook).
- Si me mandas tu archivo de audio a mí, puedo prepararlo (cortarlo en clips, pasarlo a
  16 kHz mono .wav) para que quede listo para subir.

## Si algo falla
- Si una celda de descarga falla, vuelve a correr **solo esa celda**.
- Fallback oficial (siempre actualizado): notebook `automatic_model_training.ipynb`
  en https://github.com/dscripka/openWakeWord (carpeta `notebooks`).

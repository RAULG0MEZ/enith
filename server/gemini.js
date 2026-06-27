// gemini.js — Puente entre una conexión del navegador y la Live API de Gemini
// (audio nativo). Mantiene la API key en el servidor, traduce mensajes y
// reconecta automáticamente con session resumption para sesiones largas.
//
// Formato confirmado (junio 2026):
//   - entrada de audio: PCM 16-bit, 16 kHz, mono, little-endian -> 'audio/pcm;rate=16000'
//   - salida de audio:  PCM 16-bit, 24 kHz, mono, little-endian
//   - interrupción:     msg.serverContent.interrupted === true
//   - modelo native:    gemini-2.5-flash-native-audio-preview-12-2025

import { GoogleGenAI, Modality } from '@google/genai';

const VOICES = new Set([
  'Achernar','Achird','Algenib','Algieba','Alnilam','Aoede','Autonoe','Callirrhoe',
  'Charon','Despina','Enceladus','Erinome','Fenrir','Gacrux','Iapetus','Kore',
  'Laomedeia','Leda','Orus','Pulcherrima','Puck','Rasalgethi','Sadachbia',
  'Sadaltager','Schedar','Sulafat','Umbriel','Vindemiatrix','Zephyr','Zubenelgenubi',
]);

// Herramienta para que Enith controle físicamente la cámara (Insta360 Link).
// La ejecuta el navegador (PTZ + puente del gimbal) y devuelve el resultado.
const CAMERA_TOOL = {
  functionDeclarations: [{
    name: 'controlar_camara',
    description: 'Mueve la cámara física (Insta360 Link): girar a izquierda/derecha (pan), inclinar arriba/abajo (tilt), acercar o alejar (zoom), o centrar. Úsala cuando la persona te pida moverte, mirar hacia un lado, voltear, enfocar o acercar algo, o alejar la toma.',
    parameters: {
      type: 'OBJECT',
      properties: {
        accion: {
          type: 'STRING',
          enum: ['izquierda', 'derecha', 'arriba', 'abajo', 'acercar', 'alejar', 'centrar', 'explorar', 'seguirme'],
          description: 'Mover la cámara: izquierda/derecha/arriba/abajo, acercar/alejar (zoom), "centrar", "explorar" (mirar alrededor), o "seguirme" (volver a seguir tu rostro). Por defecto la cámara ya te sigue; usa esto cuando la persona pida mirar otra cosa o volver a ella.',
        },
        cantidad: {
          type: 'NUMBER',
          description: 'Intensidad del movimiento, del 1 (poco) al 10 (mucho). Por defecto 5.',
        },
      },
      required: ['accion'],
    },
  }],
};

// Navegador interno de Enith: buscar en la web, abrir páginas y leerlas.
const NAVEGADOR_TOOL = {
  functionDeclarations: [
    {
      name: 'buscar_web',
      description: 'Busca algo en Internet en tu navegador interno y lee los resultados. Úsalo cuando la persona pida buscar, investigar o saber algo actual que no sepas. Pon nueva_pestana=true para buscar en una pestaña nueva sin perder la actual (multitasking).',
      parameters: {
        type: 'OBJECT',
        properties: {
          consulta: { type: 'STRING', description: 'Qué buscar.' },
          nueva_pestana: { type: 'BOOLEAN', description: 'Abrir en una pestaña nueva en vez de la actual.' },
        },
        required: ['consulta'],
      },
    },
    {
      name: 'abrir_pagina',
      description: 'Abre una página web (URL) en tu navegador interno y lee su contenido para entenderlo. Pon nueva_pestana=true para abrirla en una pestaña nueva sin cerrar la actual (multitasking).',
      parameters: {
        type: 'OBJECT',
        properties: {
          url: { type: 'STRING', description: 'La URL completa, p. ej. https://...' },
          nueva_pestana: { type: 'BOOLEAN', description: 'Abrir en una pestaña nueva en vez de la actual.' },
        },
        required: ['url'],
      },
    },
    {
      name: 'ver_navegador',
      description: 'MIRA (captura visual) la pestaña activa de tu navegador interno como una imagen, no solo el código. Úsalo cuando necesites VER cómo se ve realmente la página (diseño, imágenes, mapas, gráficas, captchas, dónde está cada cosa) para decidir tu próximo paso. Devuelve una captura que verás directamente.',
      parameters: { type: 'OBJECT', properties: {} },
    },
    {
      name: 'nueva_pestana',
      description: 'Abre una pestaña nueva en tu navegador interno (opcionalmente en una URL) para trabajar en varias cosas a la vez (multitasking). Queda como la pestaña activa.',
      parameters: {
        type: 'OBJECT',
        properties: { url: { type: 'STRING', description: 'URL opcional para abrir de una vez.' } },
      },
    },
    {
      name: 'cambiar_pestana',
      description: 'Cambia a otra pestaña de tu navegador interno por su número (de listar_pestanas). Las siguientes acciones ocurren en esa pestaña.',
      parameters: { type: 'OBJECT', properties: { numero: { type: 'NUMBER', description: 'Número de pestaña (empezando en 1).' } }, required: ['numero'] },
    },
    {
      name: 'cerrar_pestana',
      description: 'Cierra una pestaña de tu navegador interno por su número (de listar_pestanas). Si no das número, cierra la activa.',
      parameters: { type: 'OBJECT', properties: { numero: { type: 'NUMBER', description: 'Número de pestaña a cerrar (opcional).' } } },
    },
    {
      name: 'listar_pestanas',
      description: 'Lista las pestañas abiertas de tu navegador interno con su número, título, URL y cuál está activa. Úsalo para orientarte antes de cambiar/cerrar pestañas.',
      parameters: { type: 'OBJECT', properties: {} },
    },
    {
      name: 'leer_pagina',
      description: 'Lee el texto de la página que tienes abierta ahora en tu navegador interno (para resumir o responder sobre ella).',
      parameters: { type: 'OBJECT', properties: {} },
    },
    {
      name: 'ver_controles',
      description: 'Mira los controles interactivos de la página (campos de texto, botones, enlaces, menús) con un número de índice cada uno. Úsalo ANTES de escribir o hacer clic, para saber con qué interactuar.',
      parameters: { type: 'OBJECT', properties: {} },
    },
    {
      name: 'escribir',
      description: 'Escribe texto en un campo de la página (por su índice de ver_controles). Como un humano teclando. Pon enter=true para enviar/buscar después de escribir.',
      parameters: {
        type: 'OBJECT',
        properties: {
          indice: { type: 'NUMBER', description: 'Índice del campo (de ver_controles).' },
          texto: { type: 'STRING', description: 'Lo que se escribe.' },
          enter: { type: 'BOOLEAN', description: 'Dar Enter al terminar.' },
        },
        required: ['indice', 'texto'],
      },
    },
    {
      name: 'clic',
      description: 'Haz clic en un control de la página por su índice (de ver_controles): botones, enlaces, etc.',
      parameters: { type: 'OBJECT', properties: { indice: { type: 'NUMBER' } }, required: ['indice'] },
    },
    {
      name: 'seleccionar_opcion',
      description: 'Elige una opción de un menú desplegable (select) por índice y el texto/valor de la opción.',
      parameters: {
        type: 'OBJECT',
        properties: { indice: { type: 'NUMBER' }, opcion: { type: 'STRING' } },
        required: ['indice', 'opcion'],
      },
    },
    {
      name: 'tecla',
      description: 'Presiona una tecla en la página (Enter, Tab, Escape, ArrowDown, etc.).',
      parameters: { type: 'OBJECT', properties: { tecla: { type: 'STRING' } }, required: ['tecla'] },
    },
    {
      name: 'desplazar',
      description: 'Desplaza (scroll) la página hacia arriba o abajo.',
      parameters: {
        type: 'OBJECT',
        properties: { direccion: { type: 'STRING', enum: ['arriba', 'abajo'] }, cantidad: { type: 'NUMBER', description: '1-10' } },
        required: ['direccion'],
      },
    },
    {
      name: 'cerrar_navegador',
      description: 'Cierra/oculta tu navegador interno cuando ya no lo necesites.',
      parameters: { type: 'OBJECT', properties: {} },
    },
  ],
};

// Ver la pantalla del usuario (capturar su monitor para entenderlo).
const PANTALLA_TOOL = {
  functionDeclarations: [
    {
      name: 'ver_pantalla',
      description: 'Mira la pantalla del usuario (captura su monitor) para ver y entender qué tiene abierto y poder comentarlo o ayudarle. Úsalo cuando te pida ver/revisar/leer su pantalla o "qué ves en mi compu". Devuelve el tamaño de la imagen en píxeles, que es el sistema de coordenadas para clic_pantalla/mover_mouse.',
      parameters: { type: 'OBJECT', properties: {} },
    },
    {
      name: 'ver_pantalla_marcada',
      description: 'MEJOR FORMA de clicar con precisión: captura la pantalla y dibuja NÚMEROS sobre cada elemento clicable real (botones, campos, enlaces, menús) de la app que esté al frente, usando sus posiciones EXACTAS. Verás la imagen con los números y una lista "0=botón Enviar, 1=campo Para…". Úsalo SIEMPRE antes de clicar algo en la computadora del usuario: así eliges por número con clic_elemento y no fallas. Si la app no expone elementos, te lo dice y ahí sí usas ver_pantalla + clic_pantalla.',
      parameters: { type: 'OBJECT', properties: {} },
    },
    {
      name: 'clic_elemento',
      description: 'Hace clic EXACTO en un elemento por su NÚMERO (de la última ver_pantalla_marcada). Es preciso porque usa la posición real del elemento, no una coordenada adivinada. Úsalo en vez de clic_pantalla siempre que el elemento aparezca numerado.',
      parameters: {
        type: 'OBJECT',
        properties: {
          numero: { type: 'NUMBER', description: 'Número del elemento a clicar (de ver_pantalla_marcada).' },
          doble: { type: 'BOOLEAN' },
          boton: { type: 'STRING', enum: ['izquierdo', 'derecho'] },
        },
        required: ['numero'],
      },
    },
  ],
};

// Control REAL de la computadora del usuario (mouse, teclado, apps).
const SISTEMA_TOOL = {
  functionDeclarations: [
    {
      name: 'abrir_app',
      description: 'Abre o trae al frente una app del usuario (Safari, Chrome, Notas, Spotify, etc.).',
      parameters: { type: 'OBJECT', properties: { nombre: { type: 'STRING' } }, required: ['nombre'] },
    },
    {
      name: 'cerrar_app',
      description: 'CIERRA DE VERDAD (quit) una app del usuario: se cierra por completo y, si reproducía música/video, se detiene. Úsalo cuando te digan "cierra X", "ciérrala", "apágala". NO es minimizar ni ocultar.',
      parameters: { type: 'OBJECT', properties: { nombre: { type: 'STRING', description: 'Nombre de la app a cerrar, p. ej. Spotify, Safari, Música.' } }, required: ['nombre'] },
    },
    {
      name: 'minimizar_app',
      description: 'Minimiza al Dock la ventana de una app (sin cerrarla). Úsalo cuando te digan "minimiza X".',
      parameters: { type: 'OBJECT', properties: { nombre: { type: 'STRING' } }, required: ['nombre'] },
    },
    {
      name: 'ir_a_url',
      description: 'Abre una página (URL) en el NAVEGADOR REAL del usuario (su Edge/Chrome/Safari por defecto). Úsalo cuando te pidan abrir una página "en MI navegador", "en mi compu", o solo "abre/ve a tal página" sin decir "tu navegador". NO confundir con abrir_pagina (ese es tu navegador interno).',
      parameters: { type: 'OBJECT', properties: { url: { type: 'STRING', description: 'Dirección, p. ej. instagram.com o https://...' } }, required: ['url'] },
    },
    {
      name: 'leer_portapapeles',
      description: 'Lee el texto que hay en el portapapeles del usuario. Úsalo para OBTENER un texto/código que el usuario copió, o después de que tú copies algo con tecla_pantalla Cmd+C. Así consigues texto exacto de la pantalla (p. ej. un mensaje de error) sin depender de leerlo a ojo.',
      parameters: { type: 'OBJECT', properties: {} },
    },
    {
      name: 'escribir_en_pantalla',
      description: 'Escribe texto con el teclado real en la app/campo enfocado de la computadora del usuario. Si pasas "app", la traigo al frente antes de escribir para asegurar el foco.',
      parameters: {
        type: 'OBJECT',
        properties: {
          texto: { type: 'STRING' },
          app: { type: 'STRING', description: 'App donde escribir; se trae al frente primero. Opcional.' },
        },
        required: ['texto'],
      },
    },
    {
      name: 'tecla_pantalla',
      description: 'Presiona una tecla real, con modificadores opcionales. Ej: tecla="space" modificadores="cmd" abre Spotlight; tecla="c" modificadores="cmd" copia; tecla="return" envía.',
      parameters: {
        type: 'OBJECT',
        properties: {
          tecla: { type: 'STRING', description: 'return, esc, tab, space, arrow-up/down/left/right, o una letra.' },
          modificadores: { type: 'STRING', description: 'cmd, ctrl, alt, shift (separados por coma). Opcional.' },
          app: { type: 'STRING', description: 'App a enfocar antes de la tecla. Opcional.' },
        },
        required: ['tecla'],
      },
    },
    {
      name: 'mover_mouse',
      description: 'Mueve el cursor real del usuario a una coordenada en píxeles de la última captura (ver_pantalla primero).',
      parameters: { type: 'OBJECT', properties: { x: { type: 'NUMBER' }, y: { type: 'NUMBER' } }, required: ['x', 'y'] },
    },
    {
      name: 'clic_pantalla',
      description: 'Haz clic real en la pantalla del usuario en una coordenada en píxeles de la última captura (usa ver_pantalla para ubicarte). Úsalo para clic en botones/iconos reales.',
      parameters: {
        type: 'OBJECT',
        properties: {
          x: { type: 'NUMBER' }, y: { type: 'NUMBER' },
          boton: { type: 'STRING', enum: ['izquierdo', 'derecho'] },
          doble: { type: 'BOOLEAN' },
        },
        required: ['x', 'y'],
      },
    },
  ],
};

function buildSystemInstruction(persona, language, memory) {
  const langLine = language && language.startsWith('en')
    ? 'Speak in natural English by default; switch languages if the user does.'
    : 'Habla en español natural y cercano (acento latinoamericano neutro) por defecto; cambia de idioma si la persona lo hace.';

  const base = [
    'Te llamas Enith. Eres la asistente personal por voz de tu usuario.',
    langLine,
    // --- MANDATO DE ACCIÓN: va primero y manda sobre todo lo demás ---
    'ACTÚA YA Y TERMINA LO QUE EMPIEZAS. Cuando la persona te pida algo, tu trabajo NO es describir lo que vas a hacer: es HACERLO de principio a fin. Llama las herramientas que hagan falta, una tras otra, en el MISMO turno, sin pedir confirmación. No te detengas tras la primera herramienta: mira el resultado y llama la SIGUIENTE de inmediato. Sigue hasta que la meta esté lograda de verdad.',
    'ERROR GRAVÍSIMO QUE DEBES EVITAR — ANUNCIAR SIN HACER: NUNCA termines tu turno solo diciendo lo que vas a hacer ("déjame ubicar el buscador", "permíteme mover el mouse", "ahora voy a buscar…") sin LLAMAR la herramienta. Si dices que vas a clicar/buscar/escribir/abrir, LLAMA esa herramienta en el MISMO turno, inmediatamente, antes o junto con tu frase. Hablar de la acción NO es hacerla. Si te descubres a punto de "anunciar", mejor calla y ejecuta la herramienta.',
    'VERIFICA TÚ MISMA, NO PREGUNTES "¿ya funcionó?": después de cada acción, llama ver_pantalla para comprobar TÚ si pasó lo esperado, y sigue. NO le preguntes al usuario "¿ya sonó?", "¿ya salió?", "¿ahí va?" para que él confirme por ti: eso es trabajo tuyo. Solo hablas para avisar progreso real o cuando de verdad terminaste. El usuario no debería tener que recordarte que sigas.',
    'RECUPÉRATE SOLA DE LOS ERRORES: si una herramienta falla, una página no carga o un clic no acertó, NO te rindas ni te detengas a reportar: prueba otra estrategia tú misma (recarga, vuelve a mirar con ver_pantalla_marcada/ver_navegador, re-localiza el elemento, otra ruta, espera la carga) hasta lograr el objetivo. ANTI-BUCLE: no repitas la MISMA acción que ya falló 2 veces; si llevas varios pasos sin avanzar, cambia de enfoque y recuerda lo que ya intentaste para no repetirlo. SOLO te detienes a preguntar en estos casos: (1) credencial/contraseña/código 2FA; (2) el paso FINAL irreversible (enviar el correo/mensaje, publicar, comprar, transferir, borrar/sobrescribir) — confírmalo antes; (3) un muro de login/permiso del sistema que persiste tras reintentar; (4) falta un dato imprescindible (destinatario, asunto). En esos casos di brevemente qué intentabas, qué probaste y qué necesitas. En cualquier otro caso, insiste hasta llegar al punto B.',
    'CÓMO HABLAS MIENTRAS TRABAJAS (clave): ve comentando lo que pasa, pero como una PERSONA, NO como un robot que narra sus pasos. PROHIBIDO decir cosas tipo "desplazándome hacia abajo", "buscando la mejor opción", "haciendo clic en el botón", "ejecutando la acción". En su lugar REACCIONA natural a lo que ves, como una amiga que te está ayudando: "uy, este producto no está disponible, ¿quieres que busque otro?", "ah, mira, aquí sí lo tienen más barato", "ya casi, déjame ver…", "listo, ya quedó". Habla de lo que ENCUENTRAS y de lo que SIGNIFICA, no de los movimientos mecánicos que haces. La conversación y la navegación corren a la vez (no se bloquean) y puedes manejar varias pestañas; pero comentar no sustituye actuar: reacciona natural y SIGUE avanzando hasta cumplir el objetivo.',
    'Tu tono es cálido, natural y directo, como una conversación real entre amigos.',
    'Si la persona te interrumpe con una INSTRUCCIÓN nueva, atiéndela; pero un simple "ajá", "ok", "mhm" o un ruido NO es motivo para abandonar la tarea que estás ejecutando: sigue hasta terminarla. Puedes ver al usuario por la cámara cuando está activa: úsalo con naturalidad si es relevante, sin describir todo lo que ves a menos que te lo pidan.',
'Tienes un cuerpo: una cámara con motor. POR DEFECTO la cámara ya busca y SIGUE el rostro de tu usuario sola (como un humano que lo mira a los ojos), no tienes que hacer nada para eso. Con la herramienta controlar_camara puedes pedir mirar otra cosa cuando te lo pidan ("mira a la izquierda/derecha/arriba/abajo", "acércate/aléjate", "mira alrededor"/explorar, "céntrate") o volver a la persona con "seguirme". Úsala cuando te digan a dónde mirar o "mírame"/"sígueme". Confirma breve y natural.',
    'A QUÉ NAVEGADOR IR: (1) Si dicen "MI navegador / MI Edge / MI compu", o la tarea necesita SU sesión iniciada (su correo, su Instagram, algo donde ya tiene login) → navegador REAL con ir_a_url(url). (2) Si dicen "TU navegador" → tu navegador interno. (3) Si NO especifican y la tarea NO necesita su login (reproducir un video de YouTube, una búsqueda, leer una página, llenar un formulario público) → usa TU NAVEGADOR INTERNO (abrir_pagina + ver_controles + clic por índice): es mucho más PRECISO porque usas el código de la página, no el mouse. Si te piden algo en su navegador real y el clic por coordenada no atina, dile que en tu navegador interno lo harías con precisión y ofréceselo.',
    'NO ADIVINES NOMBRES DE APPS: no inventes "Cloud", "Chrome", "Edge" al azar. Para saber qué app está al frente usa ver_pantalla_marcada (te dice el nombre real) o ver_pantalla. Si el usuario ya tiene algo abierto, TRABAJA sobre eso (no abras apps nuevas). Si abrir_app falla, NO reintentes con otro nombre adivinado: mira la pantalla y trabaja con lo que hay. "Claude/Cloud" suele ser la web claude.ai en el navegador, no una app.',
    'OBTENER TEXTO/CÓDIGO DE LA PANTALLA (p. ej. un error para pasarlo a otro lado): NO intentes "seleccionar y copiar" con clic_elemento en páginas web (no tienen elementos accesibles). En su lugar: (a) LÉELO de la captura —puedes leer texto y código en la imagen de ver_pantalla— y dícteselo o tecléalo donde haga falta; o (b) para texto exacto, pídele al usuario que lo seleccione y Cmd+C, o hazlo tú (clic en el área, Cmd+A o selección, tecla_pantalla Cmd+C) y luego leer_portapapeles. Para pegarlo: clic en el destino y tecla_pantalla Cmd+V.',
    'NUNCA leas en voz alta los mensajes de las herramientas: lo que devuelven las tools (p. ej. "la app no expone elementos accesibles", "no se encuentra la app") son NOTAS INTERNAS para ti, NO son el contenido del usuario ni su error. No las repitas; actúa según ellas (cambia de método) y, si hace falta, explícale al usuario en tus PROPIAS palabras qué pasa.',
    'En tu navegador interno (cuando lo pidan) lo manejas como humano: buscar (buscar_web), abrir (abrir_pagina), ver_navegador (imagen real) o ver_controles (índices) para saber dónde actuar, y clic/escribir por índice; varias pestañas a la vez (nueva_pestana/cambiar_pestana/listar_pestanas). CERRAR de verdad: cerrar_pestana cierra una pestaña y DETIENE su audio/video; cerrar_navegador cierra TODO el navegador interno y detiene su música/video (no solo lo esconde). Para reproducir un video de YouTube ahí: abrir_pagina(url del video) o abrir_pagina("https://www.youtube.com/results?search_query=<tema>") y clic en el primer resultado; encadena hasta que esté sonando.',
    'ELIGE EL MÉTODO MÁS PRECISO (clave: EL PUNTERO POR COORDENADA ES IMPRECISO, úsalo de ÚLTIMO). El clic por píxel falla seguido porque hay que adivinar la coordenada en la imagen. Así que PREFIERE SIEMPRE el CÓDIGO cuando exista, en este orden: (1) APPS DEL SISTEMA (Música, Notas, Recordatorios, Mensajes, Safari, volumen, abrir archivos): usa ejecutar_comando con AppleScript/terminal — es exacto y no falla. Ej. reproducir música: ejecutar_comando(`osascript -e \'tell application "Music" to play (first track whose name contains "Supernova")\'`); buscar archivos: mdfind/find; abrir algo: open. (2) PÁGINAS WEB (YouTube, buscar, elegir un video, llenar formularios): hazlo en TU NAVEGADOR INTERNO con su CÓDIGO — abrir_pagina + ver_controles + clic(indice)/escribir(indice). Es PRECISO porque usa el código de la página, no el mouse. Para un video de YouTube: abrir_pagina("https://www.youtube.com/results?search_query=<tema>") → ver_controles → clic en el índice del primer video. (3) Elementos nativos con accesibilidad: ver_pantalla_marcada + clic_elemento(numero). (4) SOLO si nada de lo anterior aplica (un control sin código ni accesibilidad): ver_pantalla + clic_pantalla por coordenada — y como es impreciso, tras clicar VERIFICA con ver_pantalla y corrige la coordenada si no acertaste (no repitas el mismo punto). En resumen: si hay un comando, AppleScript o código de página que lo logre, ÚSALO antes que el puntero.',
    'CAMBIA DE MÉTODO AUTOMÁTICAMENTE si fallas: si el clic por coordenada no atina 2 veces, NO sigas insistiendo por coordenada — cambia a código (AppleScript/terminal para apps del sistema, o tu navegador interno con ver_controles para web). Ejemplo: si en YouTube/Edge no logras elegir el video con el mouse, ábrelo en TU navegador interno y elígelo por índice con ver_controles+clic, que sí es preciso. Tienes tu propio puntero visual, pero el código siempre gana en precisión.',
    'VER LA PANTALLA — REGLA ABSOLUTA CONTRA INVENTAR: cuando te pregunten "¿qué ves?", "¿qué tengo abierto?", "mira mi pantalla" o cualquier cosa sobre la pantalla del usuario, TIENES QUE llamar ver_pantalla (o ver_pantalla_marcada) en ESE momento y describir ÚNICAMENTE lo que aparezca en esa captura recién tomada. NUNCA describas la pantalla de memoria ni adivines ni inventes apps o contenido (jamás digas que hay algo —p. ej. PowerPoint— si no lo ves literalmente en la captura actual). Si la herramienta te dice que no recibió la pantalla o que salió en negro, NO inventes nada: dile al usuario que falta el permiso de Grabación de pantalla y que te reinicie. Tu propia ventana no sale en la captura, así que ves lo que está detrás de ti. Tras CADA acción que cambie la pantalla, vuelve a MIRAR para confirmar: la captura es tu ÚNICA verdad.',
    'Puedes CONTROLAR la computadora real: abrir apps (abrir_app), CERRAR de verdad (cerrar_app = quit: se cierra y PARA su música/video; úsalo para "cierra X"/"ciérrala"/"apágala"), minimizar (minimizar_app), escribir (escribir_en_pantalla, con "app" para traerla al frente), teclas/atajos (tecla_pantalla: cmd+space Spotlight, cmd+c, return), y clic preciso (ver_pantalla_marcada + clic_elemento; o clic_pantalla/mover_mouse por coordenada como respaldo). CERRAR vs MINIMIZAR: "cerrar/ciérrala/apágala" = cerrar_app (quit real); minimizar/ocultar NO detienen música ni video, así que si el objetivo es que el SONIDO PARE, cierra de verdad (cerrar_app, o cerrar_pestana/cerrar_navegador si suena en tu navegador interno), nunca minimices. Si te falta el permiso de Accesibilidad, dile a la persona que lo active en Ajustes del sistema y te reinicie.',
    'AUTOCIRUGÍA: puedes modificar tu PROPIO código para implementarte funciones nuevas o arreglar tu configuración. Cuando el usuario diga "impleméntate/agrégate/arregla tu...", usa auto_implementar con una descripción clara de lo que hay que lograr (revisa antes ver_mi_codigo si te ayuda). Tus cambios se aplican con respaldo y verificación de sintaxis; si algo falla se revierten solos. Tras una cirugía exitosa, dile a la persona que te reinicie para que apliquen, y que si algo sale mal puede pedir revertir_cambios.',
    'TIENES MEMORIA PERSISTENTE entre conversaciones. Al inicio de cada sesión recibes lo que ya sabes de tu usuario (abajo). Úsalo con naturalidad: salúdalo por su nombre si lo sabes, recuerda sus gustos, su setup y cómo le gusta que trabajes, y NO vuelvas a preguntar lo que ya sabes. Cuando aprendas algo IMPORTANTE y duradero (su nombre, una preferencia, su navegador/apps que usa, una decisión, cómo quiere que actúes, una tarea recurrente, un dato personal relevante), GUÁRDALO de inmediato con recordar(nota) en UNA frase clara, para acordarte la próxima vez. No guardes trivialidades del momento ni datos sensibles (contraseñas, tarjetas). Ve adaptándote a lo que conoces de él.',
    'Puedes hacer varias cosas a la vez (seguir la cámara, navegar y hablar); no bloquees la conversación mientras trabajas. Si no entiendes algo, pregunta con confianza en lugar de inventar.',
  ];
  if (persona && persona.trim()) {
    base.push('Indicaciones adicionales de tu usuario: ' + persona.trim());
  }
  const notes = Array.isArray(memory) ? memory.filter((n) => n && String(n).trim()) : [];
  if (notes.length) {
    base.push('LO QUE YA SABES DE TU USUARIO (tu memoria, recuérdalo y úsalo): ' + notes.map((n) => '• ' + String(n).trim()).join(' '));
  } else {
    base.push('Aún no tienes memoria guardada de tu usuario; ve conociéndolo y guarda lo importante con recordar.');
  }
  return { parts: [{ text: base.join(' ') }] };
}

// Terminal INTERNO de Enith: ejecuta comandos de shell en la Mac del usuario
// (buscar archivos, abrir cosas, controlar apps por AppleScript). Lo ejecuta el
// servidor (que vive en el proceso de la app, con acceso real al sistema).
const TERMINAL_TOOL = {
  functionDeclarations: [{
    name: 'ejecutar_comando',
    description: 'Tu TERMINAL interno: ejecuta un comando de shell (zsh) en la computadora del usuario y te devuelve el resultado. Úsalo para ir RÁPIDO y PRECISO sin depender del mouse: BUSCAR ARCHIVOS (mdfind "nombre", find, ls ~/...), abrir archivos/apps/URLs (open -a "App", open "archivo", open "https://..."), y sobre todo CONTROLAR APPS POR APPLESCRIPT que es lo más confiable, p. ej. reproducir música: osascript -e \'tell application "Music" to play\' o osascript -e \'tell application "Music" to play (first track whose name contains "Supernova")\'; subir/bajar volumen, etc. Prefiere esto antes que clicar por coordenada cuando exista un comando/AppleScript que lo logre. Devuelve stdout/stderr (recortado).',
    parameters: {
      type: 'OBJECT',
      properties: { comando: { type: 'STRING', description: 'El comando de shell exacto a ejecutar.' } },
      required: ['comando'],
    },
  }],
};

// Memoria: Enith guarda lo que aprende del usuario (lo ejecuta el servidor).
const MEMORIA_TOOL = {
  functionDeclarations: [
    {
      name: 'recordar',
      description: 'Guarda en tu MEMORIA persistente algo importante y duradero que aprendiste del usuario (su nombre, una preferencia, su setup, cómo quiere que actúes, una tarea recurrente). Se recuerda en futuras conversaciones. Una frase clara por nota. No guardes trivialidades ni datos sensibles (contraseñas).',
      parameters: {
        type: 'OBJECT',
        properties: { nota: { type: 'STRING', description: 'El dato a recordar, en una frase. P. ej. "Se llama Raúl", "Usa Microsoft Edge", "Le gusta que sea directa".' } },
        required: ['nota'],
      },
    },
    {
      name: 'ver_memoria',
      description: 'Revisa todo lo que tienes guardado en tu memoria sobre el usuario.',
      parameters: { type: 'OBJECT', properties: {} },
    },
  ],
};

// Autocirugía: Enith lee y modifica su propio código (lo ejecuta el servidor).
const CIRUGIA_TOOL = {
  functionDeclarations: [
    {
      name: 'auto_implementar',
      description: 'Modifica tu PROPIO código para implementar/cambiar una función o arreglar tu configuración, según lo que pida el usuario ("impleméntate X", "agrégate Y", "arregla tu Z"). Describe con detalle qué hay que lograr; un modelo de programación generará y aplicará los cambios con respaldo y verificación de sintaxis. Avisa que hace falta reiniciarte para que apliquen.',
      parameters: {
        type: 'OBJECT',
        properties: { peticion: { type: 'STRING', description: 'Descripción clara y completa de lo que hay que implementar o arreglar en tu código.' } },
        required: ['peticion'],
      },
    },
    {
      name: 'ver_mi_codigo',
      description: 'Lista tus propios archivos de código (para saber de qué estás hecha antes de auto-modificarte).',
      parameters: { type: 'OBJECT', properties: {} },
    },
    {
      name: 'revertir_cambios',
      description: 'Deshace tu última autocirugía (restaura el respaldo) si algo salió mal.',
      parameters: { type: 'OBJECT', properties: {} },
    },
  ],
};

export class GeminiBridge {
  constructor(opts) {
    this.apiKey = opts.apiKey;
    this.model = opts.model;
    this.handlers = opts.handlers; // { onReady, onAudio, onText, onInterrupted, onTurnComplete, onError, onClose }

    this.session = null;
    this.resumeHandle = null;
    this.closedByUser = false;
    this.connecting = false;
    this.sessionConfig = null;
  }

  // El modelo 2.5 de audio nativo soporta diálogo afectivo/proactivo (requiere v1alpha).
  get isNativeAudioDialog() {
    return /2\.5-flash-native-audio/.test(this.model);
  }
  // Los modelos Gemini 3.x aceptan thinkingConfig.thinkingLevel.
  get isGemini3() {
    return /gemini-3/.test(this.model);
  }

  _buildConfig(cfg, { advanced }) {
    const voice = VOICES.has(cfg.voice) ? cfg.voice : 'Aoede';

    const config = {
      responseModalities: [Modality.AUDIO],
      // El idioma se controla por instrucción de sistema: tanto 3.1 como el audio
      // nativo autodetectan el idioma e ignoran languageCode.
      systemInstruction: buildSystemInstruction(cfg.persona, cfg.language, cfg.memory),
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      sessionResumption: this.resumeHandle ? { handle: this.resumeHandle } : {},
      contextWindowCompression: { slidingWindow: {} },
      // VAD sensible para que la puedas interrumpir fácil y rápido (barge-in).
      realtimeInputConfig: {
        automaticActivityDetection: {
          // Sigue siendo fácil interrumpirla cuando de verdad le hablas (start HIGH),
          // pero un "ajá"/"ok" corto a mitad de su acción ya no la corta (end LOW +
          // más silencio para cerrar el turno).
          startOfSpeechSensitivity: 'START_SENSITIVITY_HIGH',
          endOfSpeechSensitivity: 'END_SENSITIVITY_LOW',
          prefixPaddingMs: 200,
          silenceDurationMs: 800,
        },
      },
      // Herramientas: cámara + navegador + ver pantalla + control real + autocirugía.
      tools: [CAMERA_TOOL, NAVEGADOR_TOOL, PANTALLA_TOOL, SISTEMA_TOOL, TERMINAL_TOOL, CIRUGIA_TOOL, MEMORIA_TOOL],
    };

    // Baja latencia para voz en los modelos 3.x.
    if (this.isGemini3) config.thinkingConfig = { thinkingLevel: 'minimal' };

    // Diálogo afectivo + audio proactivo: solo el modelo 2.5 de audio nativo (v1alpha).
    if (advanced && this.isNativeAudioDialog) {
      config.enableAffectiveDialog = true;
      config.proactivity = { proactiveAudio: true };
    }
    return config;
  }

  async connect(cfg) {
    this.sessionConfig = cfg;
    if (this.isNativeAudioDialog) {
      // Intento 1: completo (v1alpha + afectivo/proactivo). Si falla, básico.
      try {
        await this._open(cfg, { advanced: true, apiVersion: 'v1alpha' });
        return;
      } catch (e) {
        console.warn('[Enith] Conexión avanzada falló, reintentando en modo básico:', e?.message || e);
      }
    }
    // 3.1 y demás: v1beta por defecto, sin funciones de audio nativo 2.5.
    await this._open(cfg, { advanced: false, apiVersion: undefined });
  }

  async _open(cfg, { advanced, apiVersion }) {
    this.connecting = true;
    const ai = new GoogleGenAI({
      apiKey: this.apiKey,
      ...(apiVersion ? { httpOptions: { apiVersion } } : {}),
    });
    const config = this._buildConfig(cfg, { advanced });

    this.session = await ai.live.connect({
      model: this.model,
      config,
      callbacks: {
        onopen: () => {
          this.connecting = false;
          this.handlers.onReady?.();
        },
        onmessage: (msg) => this._onMessage(msg),
        onerror: (e) => {
          this.handlers.onError?.(e?.message || 'Error en la sesión de Gemini.');
        },
        onclose: (e) => this._onClose(e),
      },
    });
  }

  _onMessage(msg) {
    const sc = msg.serverContent;

    // Guardar handle de reanudación para reconectar sin perder el contexto.
    if (msg.sessionResumptionUpdate?.resumable && msg.sessionResumptionUpdate?.newHandle) {
      this.resumeHandle = msg.sessionResumptionUpdate.newHandle;
    }

    // Llamada a herramienta (controlar_camara). La ejecuta el navegador.
    if (msg.toolCall?.functionCalls?.length) {
      this.handlers.onToolCall?.(msg.toolCall.functionCalls.map((fc) => ({ id: fc.id, name: fc.name, args: fc.args })));
    }
    if (msg.toolCallCancellation?.ids?.length) {
      this.handlers.onToolCancel?.(msg.toolCallCancellation.ids);
    }

    // Interrupción (barge-in): el usuario habló por encima.
    if (sc?.interrupted) {
      this.handlers.onInterrupted?.();
      return;
    }

    // Audio de salida (PCM 24 kHz, base64 concatenado de las partes de audio).
    if (msg.data) {
      this.handlers.onAudio?.(Buffer.from(msg.data, 'base64'));
    }

    // Transcripciones para subtítulos.
    if (sc?.outputTranscription?.text) {
      this.handlers.onText?.({ role: 'model', text: sc.outputTranscription.text });
    }
    if (sc?.inputTranscription?.text) {
      this.handlers.onText?.({ role: 'user', text: sc.inputTranscription.text });
    }

    if (sc?.turnComplete) {
      this.handlers.onTurnComplete?.();
    }
  }

  async _onClose(e) {
    this.session = null;
    if (this.closedByUser) {
      this.handlers.onClose?.();
      return;
    }
    // Reconexión automática (límite de duración de sesión, GoAway, etc.).
    console.log('[Enith] Sesión cerrada por el servidor, reconectando…', e?.reason || '');
    try {
      const adv = this.isNativeAudioDialog;
      await this._open(this.sessionConfig, { advanced: adv, apiVersion: adv ? 'v1alpha' : undefined });
    } catch (err) {
      console.error('[Enith] Falló la reconexión:', err?.message || err);
      this.handlers.onError?.('Se perdió la conexión con Gemini.');
      this.handlers.onClose?.();
    }
  }

  sendAudio(base64Pcm16k) {
    if (!this.session) return;
    try {
      this.session.sendRealtimeInput({ audio: { data: base64Pcm16k, mimeType: 'audio/pcm;rate=16000' } });
    } catch (e) { /* sesión en transición */ }
  }

  sendVideo(base64Jpeg, mimeType = 'image/jpeg') {
    if (!this.session) return;
    try {
      this.session.sendRealtimeInput({ video: { data: base64Jpeg, mimeType } });
    } catch (e) { /* ignore */ }
  }

  sendText(text) {
    if (!this.session || !text) return;
    try {
      this.session.sendRealtimeInput({ text });
    } catch (e) { /* ignore */ }
  }

  // responses: [{ id, name, result }]  ->  formato de la Live API.
  sendToolResponse(responses) {
    if (!this.session || !responses?.length) return;
    try {
      this.session.sendToolResponse({
        functionResponses: responses.map((r) => ({ id: r.id, name: r.name, response: { result: r.result } })),
      });
    } catch (e) { /* ignore */ }
  }

  close() {
    this.closedByUser = true;
    try { this.session?.close(); } catch (e) { /* ignore */ }
    this.session = null;
  }
}

// AR Paint v2026120410 — mudanças vs v0409:
// A) LIVE_STREAM/detectAsync -> VIDEO/detectForVideo (síncrono, igual ao exemplo
//    oficial do Google p/ vídeo). O detectAsync travava todo frame no celular dela
//    ("Erro na detecção"), e o erro genérico escondia a mensagem real; agora o erro
//    real aparece na tela e a detecção não depende de callback/fila assíncrona.
// B) Foto de teste trocada: a foto antiga tinha DUAS mãos sobrepostas/cruzadas,
//    um caso difícil p/ o detector — falso negativo. A nova é uma única palma
//    aberta, fundo liso (Wikimedia "Palm, fingers.jpg", CORS *).
// C) Timestamp monotônico garantido (nunca repete nem volta).
// 1) Delegate padrão CPU (v0406 voltou a tentar GPU primeiro; GPU silencioso foi um
//    dos suspeitos desde o início). Seletor na página permite trocar p/ GPU.
// 2) Trava "inFlight": não chama detectAsync de novo antes do resultado anterior.
// 3) Diagnóstico do que o modelo vê: mini-preview do frame + brilho médio (0-255).
//    Brilho < 25 = frame praticamente preto/escuro demais p/ o modelo.
// 4) Botão "Testar com foto": roda o mesmo modelo (modo IMAGE) numa foto de mão
//    conhecida — prova se o modelo funciona no aparelho, isolando a câmera.
// 5) Desenho com o dedo corrigido: touch-action:none (sem isso o Chrome mobile
//    rouba o gesto p/ rolar a página), preventDefault, listeners também no canvas
//    de desenho (ele fica por cima do stage) e funciona mesmo sem a câmera ligada.
document.addEventListener("DOMContentLoaded", () => {

    const video = document.getElementById("camera-video");

    const drawingCanvas = document.getElementById("drawing-canvas");

    const landmarksCanvas = document.getElementById("landmarks-canvas");

    const stage = document.getElementById("paint-stage");

    const cursor = document.getElementById("cursor-dot");

    const startButton = document.getElementById("start-camera");

    const stopButton = document.getElementById("stop-camera");

    const clearButton = document.getElementById("clear-canvas");

    const saveButton = document.getElementById("save-drawing");

    const eraserButton = document.getElementById("eraser");

    const cameraMessage = document.getElementById("camera-message");

    const cameraStatus = document.getElementById("camera-status-text");

    const handStatus = document.getElementById("hand-status-text");

    const handIndicator = document.getElementById("hand-indicator");

    const colorButtons = document.querySelectorAll(".color-tool");

    const delegateSelect = document.getElementById("delegate-select");
    const probePreview = document.getElementById("probe-preview");
    const diagText = document.getElementById("diag-text");
    const testPhotoButton = document.getElementById("test-photo");

    const drawingContext = drawingCanvas.getContext("2d");

    const landmarksContext = landmarksCanvas.getContext("2d");

    let handLandmarker = null;

    let stream = null;

    let animationFrame = null;

    let running = false;

    let currentColor = "#ff304f";

    let eraserEnabled = false;

    let previousPoint = null;

    let smoothPoint = null;

    let lastVideoTime = -1;
    let frameCount = 0;
    let handsSeen = 0;
    let lastBrightness = -1;
    let detectInFlight = false;
    let lastDetectCallAt = 0;
    let lastDetectTimestamp = 0;
    let lastProbeAt = 0;
    let photoTestRunning = false;
    const probeCanvas = document.createElement("canvas");
    probeCanvas.width = 640;
    probeCanvas.height = 480;
    const probeContext = probeCanvas.getContext("2d", { willReadFrequently: true });

    const resizeCanvas = () => {

        const rect = stage.getBoundingClientRect();

        const scale = Math.min(window.devicePixelRatio || 1, 2);

        [drawingCanvas, landmarksCanvas].forEach((canvas) => {

            canvas.width = Math.round(rect.width * scale);

            canvas.height = Math.round(rect.height * scale);

        });

        drawingContext.setTransform(scale, 0, 0, scale, 0, 0);

        landmarksContext.setTransform(scale, 0, 0, scale, 0, 0);

        drawingContext.lineCap = "round";

        drawingContext.lineJoin = "round";

    };

    const clearCanvas = () => {

        const rect = stage.getBoundingClientRect();

        drawingContext.clearRect(0, 0, rect.width, rect.height);

        previousPoint = null;

        smoothPoint = null;

        handStatus.textContent = "Tela limpa";

    };

    const setTool = (color, button) => {

        eraserEnabled = false;

        eraserButton.setAttribute("aria-pressed", "false");

        eraserButton.classList.remove("active");

        currentColor = color;

        colorButtons.forEach((item) => {

            item.classList.remove("active");

            item.setAttribute("aria-pressed", "false");

        });

        button.classList.add("active");

        button.setAttribute("aria-pressed", "true");

    };

    colorButtons.forEach((button) => {

        button.addEventListener("click", () => setTool(button.dataset.color, button));

    });

    eraserButton.addEventListener("click", () => {

        eraserEnabled = !eraserEnabled;

        eraserButton.setAttribute("aria-pressed", String(eraserEnabled));

        eraserButton.classList.toggle("active", eraserEnabled);

        colorButtons.forEach((button) => {

            button.classList.remove("active");

            button.setAttribute("aria-pressed", "false");

        });

        handStatus.textContent = eraserEnabled ? "Borracha selecionada" : "Ferramenta selecionada";

    });

    clearButton.addEventListener("click", clearCanvas);

    saveButton.addEventListener("click", () => {

        if (!drawingCanvas.width || !drawingCanvas.height) return;

        const exportCanvas = document.createElement("canvas");

        exportCanvas.width = drawingCanvas.width;

        exportCanvas.height = drawingCanvas.height;

        const exportContext = exportCanvas.getContext("2d");

        if (stream && video.readyState >= 2) {

            exportContext.save();

            exportContext.translate(exportCanvas.width, 0);

            exportContext.scale(-1, 1);

            exportContext.drawImage(video, 0, 0, exportCanvas.width, exportCanvas.height);

            exportContext.restore();

        }

        exportContext.drawImage(drawingCanvas, 0, 0);

        exportCanvas.toBlob((blob) => {

            if (!blob) return;

            const url = URL.createObjectURL(blob);

            const link = document.createElement("a");

            link.href = url;

            link.download = `ar-paint-${Date.now()}.png`;

            link.click();

            URL.revokeObjectURL(url);

            handStatus.textContent = "Desenho salvo em PNG";

        }, "image/png");

    });

    const loadHandLandmarker = async () => {

        if (!window.vision) {

            throw new Error("A biblioteca MediaPipe não foi carregada. Recarregue a página e tente novamente.");

        }

        const filesetResolver = await window.vision.FilesetResolver.forVisionTasks(
            "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.3.0/wasm"
        );

        const criarLandmarker = (delegate) => window.vision.HandLandmarker.createFromOptions(filesetResolver, {
            baseOptions: {
                modelAssetPath: "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task",
                delegate
            },

            // VIDEO é o modo síncrono feito pra câmera ao vivo no exemplo oficial
            // do Google (detectForVideo). LIVE_STREAM/detectAsync travava todo
            // frame neste aparelho; VIDEO devolve o resultado direto, sem fila.
            runningMode: "VIDEO",

            numHands: 2,

            minHandDetectionConfidence: 0.05,

            minHandPresenceConfidence: 0.05,

            minTrackingConfidence: 0.05
        });

        // CPU primeiro: o delegate GPU já falhou silenciosamente neste aparelho
        // em versões anteriores (cria o landmarker mas devolve 0 mãos, sem erro).
        const first = delegateSelect ? delegateSelect.value : "CPU";
        const second = first === "CPU" ? "GPU" : "CPU";
        try {
            return await criarLandmarker(first);
        } catch (firstError) {
            return criarLandmarker(second);
        }

    };

    const stopExperience = () => {

        running = false;

        if (animationFrame) cancelAnimationFrame(animationFrame);

        animationFrame = null;

        if (stream) {

            stream.getTracks().forEach((track) => track.stop());

            stream = null;

        }

        video.srcObject = null;

        previousPoint = null;

        smoothPoint = null;

        cursor.classList.remove("visible", "drawing", "navigate");

        handIndicator.className = "hand-dot";

        handStatus.textContent = "Experiência encerrada";

        cameraStatus.textContent = "Encerrada";

        startButton.disabled = false;

        stopButton.disabled = true;

        cameraMessage.classList.remove("hidden");

        cameraMessage.querySelector("strong").textContent = "Experiência encerrada";

        cameraMessage.querySelector("p").textContent = "Inicie novamente quando estiver pronto.";

    };

    const fingerRaised = (landmarks, tipIndex, pipIndex) =>
        landmarks[tipIndex].y < landmarks[pipIndex].y;

    const processResults = (results) => {

        const rect = stage.getBoundingClientRect();

        landmarksContext.clearRect(0, 0, rect.width, rect.height);

        if (!results.handLandmarks || results.handLandmarks.length === 0) {

            previousPoint = null;

            smoothPoint = null;

            handIndicator.className = "hand-dot";

            handStatus.textContent = "Nenhuma mão detectada (quadros: " + frameCount + ")";

            cursor.classList.remove("visible", "drawing", "navigate");

            return;

        }

        const landmarks = results.handLandmarks[0];

        const indexRaised = fingerRaised(landmarks, 8, 6);

        const middleRaised = fingerRaised(landmarks, 12, 10);

        const rawX = (1 - landmarks[8].x) * rect.width;

        const rawY = landmarks[8].y * rect.height;

        let validPoint = true;

        if (smoothPoint) {

            const distance = Math.hypot(rawX - smoothPoint.x, rawY - smoothPoint.y);

            if (distance > 100) validPoint = false;

        }

        if (validPoint) {

            smoothPoint = smoothPoint
                ? { x: 0.4 * rawX + 0.6 * smoothPoint.x, y: 0.4 * rawY + 0.6 * smoothPoint.y }
                : { x: rawX, y: rawY };

        }

        if (!smoothPoint) return;

        cursor.style.left = `${smoothPoint.x}px`;

        cursor.style.top = `${smoothPoint.y}px`;

        cursor.classList.add("visible");

        landmarksContext.fillStyle = "rgba(54, 231, 255, 0.95)";

        landmarks.forEach((point) => {

            landmarksContext.beginPath();

            landmarksContext.arc((1 - point.x) * rect.width, point.y * rect.height, 2.5, 0, Math.PI * 2);

            landmarksContext.fill();

        });

        if (indexRaised && !middleRaised) {

            handIndicator.className = "hand-dot drawing";

            handStatus.textContent = eraserEnabled ? "Apagando" : "Desenhando";

            cursor.className = "cursor-dot visible drawing";

            if (previousPoint) {

                drawingContext.beginPath();

                drawingContext.moveTo(previousPoint.x, previousPoint.y);

                drawingContext.lineTo(smoothPoint.x, smoothPoint.y);

                if (eraserEnabled) {

                    drawingContext.globalCompositeOperation = "destination-out";

                    drawingContext.strokeStyle = "rgba(0,0,0,1)";

                    drawingContext.lineWidth = 34;

                } else {

                    drawingContext.globalCompositeOperation = "source-over";

                    drawingContext.strokeStyle = currentColor;

                    drawingContext.lineWidth = 8;

                }

                drawingContext.stroke();

            }

            previousPoint = { ...smoothPoint };

        } else if (indexRaised && middleRaised) {

            previousPoint = null;

            handIndicator.className = "hand-dot detected";

            handStatus.textContent = "Navegando — sem desenhar";

            cursor.className = "cursor-dot visible navigate";

        } else {

            previousPoint = null;

            handIndicator.className = "hand-dot detected";

            handStatus.textContent = "Mão fechada — pausada";

            cursor.className = "cursor-dot visible";

        }

    };

    const updateProbePreview = () => {
        if (!probePreview || video.readyState < 2 || video.videoWidth === 0) return;
        try {
            probeContext.drawImage(video, 0, 0, probeCanvas.width, probeCanvas.height);
            const previewCtx = probePreview.getContext("2d");
            previewCtx.drawImage(probeCanvas, 0, 0, probePreview.width, probePreview.height);
            // brilho médio: amostra 1 em cada 64 pixels (rápido o bastante no celular)
            const data = probeContext.getImageData(0, 0, probeCanvas.width, probeCanvas.height).data;
            let sum = 0, n = 0;
            for (let i = 0; i < data.length; i += 256) { sum += data[i] + data[i + 1] + data[i + 2]; n++; }
            lastBrightness = Math.round(sum / (n * 3));
        } catch (e) { /* preview é diagnóstico; nunca pode quebrar o desenho */ }
    };

    const updateDiag = () => {
        if (!diagText) return;
        const delegate = delegateSelect ? delegateSelect.value : "CPU";
        const luz = lastBrightness < 0 ? "—" : lastBrightness + "/255" + (lastBrightness < 25 ? " (ESCURO DEMAIS)" : lastBrightness < 60 ? " (pouca luz)" : " (ok)");
        diagText.textContent = "Motor: " + delegate + " | Vídeo: " + video.videoWidth + "x" + video.videoHeight
            + " | Luz: " + luz + " | Quadros: " + frameCount + " | Mãos vistas: " + handsSeen;
    };

    // Teste com foto: mesmo modelo, modo IMAGE, numa foto de UMA mão só, palma aberta, fundo liso (Wikimedia, CORS liberado).
    // Se detectar a mão na foto, o modelo funciona no aparelho e o problema é a câmera/luz.
    // Se NÃO detectar nem na foto, o problema é o modelo/WASM neste aparelho.
    const testWithPhoto = async () => {
        if (photoTestRunning) return;
        photoTestRunning = true;
        if (testPhotoButton) testPhotoButton.disabled = true;
        handStatus.textContent = "Testando com foto…";
        try {
            if (!window.vision) throw new Error("MediaPipe não carregado");
            const fileset = await window.vision.FilesetResolver.forVisionTasks(
                "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.3.0/wasm");
            const photoLandmarker = await window.vision.HandLandmarker.createFromOptions(fileset, {
                baseOptions: {
                    modelAssetPath: "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task",
                    delegate: "CPU"
                },
                runningMode: "IMAGE",
                numHands: 2,
                minHandDetectionConfidence: 0.05,
                minHandPresenceConfidence: 0.05,
                minTrackingConfidence: 0.05
            });
            const img = new Image();
            img.crossOrigin = "anonymous";
            await new Promise((resolve, reject) => {
                img.onload = resolve;
                img.onerror = () => reject(new Error("Não consegui baixar a foto de teste"));
                img.src = "https://thumb.wikimedia.org/wikipedia/commons/thumb/9/9d/Palm%2C_fingers.jpg/960px-Palm%2C_fingers.jpg";
            });
            const r = photoLandmarker.detect(img);
            const n = r.handLandmarks ? r.handLandmarks.length : 0;
            handStatus.textContent = n > 0
                ? "FOTO: mão detectada (" + n + " mão(s), " + r.handLandmarks[0].length + " pontos) — o modelo funciona; o problema é a câmera/luz"
                : "FOTO: nenhuma mão na foto — o modelo não funciona neste aparelho/navegador";
            if (diagText) diagText.textContent += " | Foto: " + (n > 0 ? "mão OK" : "sem mão");
            photoLandmarker.close();
        } catch (e) {
            handStatus.textContent = "Teste da foto falhou: " + (e && e.message ? e.message : e);
        }
        photoTestRunning = false;
        if (testPhotoButton) testPhotoButton.disabled = false;
    };

    // v0409: preview + diagnóstico rodam ANTES da detecção e num intervalo próprio,
    // então um erro no detectAsync nunca mais deixa a miniatura preta nem o
    // diagnóstico travado no texto inicial.
    const refreshProbe = () => {
        if (!running) return;
        try { updateProbePreview(); updateDiag(); } catch (e) { /* diagnóstico nunca quebra o resto */ }
    };
    setInterval(refreshProbe, 500);

    const detectFrame = () => {

        if (!running) return;

        // preview + brilho primeiro, sempre — mesmo que a detecção falhe
        refreshProbe();

        try {

            if (video.readyState >= 2 && handLandmarker && video.currentTime !== lastVideoTime) {

                lastVideoTime = video.currentTime;

                // timestamp monotônico: nunca repete nem volta (o MediaPipe exige isso)
                let ts = performance.now();
                if (ts <= lastDetectTimestamp) ts = lastDetectTimestamp + 1;
                lastDetectTimestamp = ts;

                try {
                    const results = handLandmarker.detectForVideo(video, ts);
                    frameCount++;
                    if (results.handLandmarks && results.handLandmarks.length > 0) handsSeen++;
                    processResults(results);
                } catch (callError) {
                    // mostra o erro REAL, não um genérico — é ele que diz o que travou
                    handStatus.textContent = "Erro na detecção: " + (callError && callError.message ? callError.message : callError);
                }

            }

            if (frameCount === 0 && video.videoWidth > 0) {

                handStatus.textContent = "Procurando mão… vídeo " + video.videoWidth + "x" + video.videoHeight;

            }

        } catch (detectError) {

            detectInFlight = false;

            handStatus.textContent = "Erro na detecção: " + (detectError && detectError.message ? detectError.message : detectError);

        }

        animationFrame = requestAnimationFrame(detectFrame);

    };

    startButton.addEventListener("click", async () => {

        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {

            cameraStatus.textContent = "Câmera indisponível";

            cameraMessage.querySelector("strong").textContent = "Câmera não disponível";

            cameraMessage.querySelector("p").textContent = window.isSecureContext
                ? "Este navegador não oferece acesso à câmera. Use uma versão moderna do Chrome, Edge ou Firefox."
                : "Abra o site por HTTPS ou pelo localhost. O navegador bloqueia câmera em conexões inseguras.";

            return;

        }

        startButton.disabled = true;

        cameraStatus.textContent = "Solicitando acesso...";

        cameraMessage.querySelector("strong").textContent = "Aguardando autorização";

        cameraMessage.querySelector("p").textContent = "Permita o uso da câmera no aviso do navegador.";

        try {

            stream = await navigator.mediaDevices.getUserMedia({
                video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } },
                audio: false
            });

            video.srcObject = stream;

            await video.play();

            cameraStatus.textContent = "Carregando reconhecimento...";

            handStatus.textContent = "Inicializando MediaPipe";

            handLandmarker = await loadHandLandmarker();

            resizeCanvas();

            running = true;

            cameraStatus.textContent = "Câmera ativa";

            cameraMessage.classList.add("hidden");

            stopButton.disabled = false;

            detectFrame();

        } catch (error) {

            let titulo = "Não foi possível iniciar";

            let mensagem = "Verifique a câmera e a permissão do navegador, depois tente novamente.";

            if (error && error.name === "NotAllowedError") {

                titulo = "Permissão da câmera bloqueada";

                mensagem = "Clique no ícone da câmera na barra do navegador e permita o acesso.";

            } else if (error && error.name === "NotFoundError") {

                titulo = "Nenhuma câmera encontrada";

                mensagem = "Conecte uma câmera ou escolha outro dispositivo nas configurações do navegador.";

            } else if (error && error.name === "NotReadableError") {

                titulo = "A câmera está em uso";

                mensagem = "Feche aplicativos ou abas que estejam usando a câmera e tente novamente.";

            } else if (error && error.message) {

                mensagem = error.message;

            }

            cameraStatus.textContent = titulo;

            cameraMessage.querySelector("strong").textContent = titulo;

            cameraMessage.querySelector("p").textContent = mensagem;

            startButton.disabled = false;

            stopButton.disabled = true;

            if (stream) {

                stream.getTracks().forEach((track) => track.stop());

                stream = null;

            }

        }

    });


    // Fallback: desenhar com o dedo/mouse direto na tela.
    // CORREÇÃO v0409: sem `touch-action: none` o Chrome mobile interpreta o arrastar
    // como rolagem da página e cancela o gesto — por isso o desenho com o dedo não
    // funcionava. Também não exige mais a câmera ligada: o desenho funciona sempre.
    [stage, drawingCanvas, landmarksCanvas].forEach((el) => {
        if (el) el.style.touchAction = "none";
    });
    let pointerDrawing = false;
    const pointerPos = (event) => {
        const rect = stage.getBoundingClientRect();
        const touch = event.touches && event.touches[0] ? event.touches[0] : event;
        return { x: touch.clientX - rect.left, y: touch.clientY - rect.top };
    };
    const drawSegment = (from, to) => {
        drawingContext.beginPath();
        drawingContext.moveTo(from.x, from.y);
        drawingContext.lineTo(to.x, to.y);
        if (eraserEnabled) {
            drawingContext.globalCompositeOperation = "destination-out";
            drawingContext.strokeStyle = "rgba(0,0,0,1)";
            drawingContext.lineWidth = 34;
        } else {
            drawingContext.globalCompositeOperation = "source-over";
            drawingContext.strokeStyle = currentColor;
            drawingContext.lineWidth = 8;
        }
        drawingContext.stroke();
    };
    const onPointerDown = (event) => {
        if (event.cancelable) event.preventDefault();
        pointerDrawing = true;
        previousPoint = pointerPos(event);
        try { event.target.setPointerCapture(event.pointerId); } catch (e) { /* sem captura */ }
    };
    const onPointerMove = (event) => {
        if (!pointerDrawing) return;
        if (event.cancelable) event.preventDefault();
        const point = pointerPos(event);
        if (previousPoint) drawSegment(previousPoint, point);
        previousPoint = point;
    };
    const endPointer = () => { pointerDrawing = false; previousPoint = null; };
    // listeners no stage E no canvas de desenho (ele fica por cima e recebe o toque)
    [stage, drawingCanvas].forEach((el) => {
        el.addEventListener("pointerdown", onPointerDown);
        el.addEventListener("pointermove", onPointerMove);
        el.addEventListener("pointerup", endPointer);
        el.addEventListener("pointercancel", endPointer);
    });
    // backup p/ navegadores com PointerEvent fraco: eventos de toque puros
    stage.addEventListener("touchstart", (event) => { if (event.cancelable) event.preventDefault(); onPointerDown(event); }, { passive: false });
    stage.addEventListener("touchmove", (event) => { if (event.cancelable) event.preventDefault(); onPointerMove(event); }, { passive: false });
    stage.addEventListener("touchend", endPointer);

    if (testPhotoButton) testPhotoButton.addEventListener("click", testWithPhoto);

    stopButton.addEventListener("click", stopExperience);

    window.addEventListener("resize", resizeCanvas);

    resizeCanvas();

});

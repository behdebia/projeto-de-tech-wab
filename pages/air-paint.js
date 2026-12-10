// AR Paint — versão HandPose (TensorFlow.js), sem MediaPipe.
// Troca total do motor, autorizada pela Bianca em 10/12/2026:
// o MediaPipe Tasks Vision 1.3.0 (e o @mediapipe/hands legado) devolviam
// 0 mãos no celular dela (Redmi Note 15 Pro 5G) mesmo com a mão bem visível,
// luz 151/255 e 306 quadros processados — e nem a foto de teste detectava.
// Este arquivo usa @tensorflow-models/hand-pose-detection, runtime "tfjs"
// (modelo TFJS puro, NÃO o runtime "mediapipe" — esse traria o MediaPipe
// de volta), modelType "lite", com fallback automático para o pacote
// @tensorflow-models/handpose 0.0.7 (outro modelo, palm detector + skeleton)
// se o detector principal não carregar.
// Tudo o mais é igual à v0410: desenho com o dedo/mouse, cores, borracha,
// limpar, salvar PNG, prévia do que o modelo vê, medidor de luz, diagnóstico,
// botão "Testar com foto" (mesma foto: uma palma só, Wikimedia).
// Gestos no ar: indicador levantado = desenhar; indicador + médio = navegar;
// mão fechada = pausar; pinça (indicador + polegar juntos) = desenhar também
// (funciona com o dedo parado no ar, sem precisar "apontar").
// Coordenadas: os dois motores devolvem pontos em PIXELS da imagem de entrada
// (não normalizados 0-1 como o MediaPipe) — por isso a conversão usa
// video.videoWidth/video.videoHeight.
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
    const backendSelect = document.getElementById("backend-select");
    const probePreview = document.getElementById("probe-preview");
    const diagText = document.getElementById("diag-text");
    const testPhotoButton = document.getElementById("test-photo");

    const drawingContext = drawingCanvas.getContext("2d");
    const landmarksContext = landmarksCanvas.getContext("2d");

    // detector principal (hand-pose-detection) ou modelo legado (handpose 0.0.7)
    let detector = null;
    let legacyModel = null;
    let engine = null; // "hpd" ou "legacy"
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
    let lastFpsAt = 0;
    let lastFpsFrames = 0;
    let fps = 0;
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

    // Normaliza os dois motores: retorna [{ keypoints: [{x, y}] em pixels }]
    const detectOn = async (input) => {
        if (engine === "hpd") {
            const hands = await detector.estimateHands(input);
            return hands.map((h) => ({ keypoints: h.keypoints }));
        }
        const preds = await legacyModel.estimateHands(input);
        return preds.map((p) => ({
            keypoints: p.landmarks.map((lm) => ({ x: lm[0], y: lm[1] }))
        }));
    };

    const loadDetector = async () => {
        if (detector || legacyModel) return;
        if (typeof tf === "undefined") {
            throw new Error("A biblioteca TensorFlow.js não foi carregada. Recarregue a página e tente novamente.");
        }
        const wanted = backendSelect ? backendSelect.value : "webgl";
        try {
            await tf.setBackend(wanted);
            await tf.ready();
        } catch (e) {
            // webgl indisponível neste navegador -> cpu (mais lento, mas funciona)
            await tf.setBackend("cpu");
            await tf.ready();
        }
        // Motor principal: hand-pose-detection, runtime TFJS (não mediapipe!)
        try {
            if (typeof handPoseDetection === "undefined") throw new Error("hand-pose-detection não carregou");
            detector = await handPoseDetection.createDetector(
                handPoseDetection.SupportedModels.MediaPipeHands,
                { runtime: "tfjs", modelType: "lite", maxHands: 2 }
            );
            engine = "hpd";
        } catch (primaryError) {
            // Fallback: pacote handpose 0.0.7, outro modelo (palm detector + skeleton)
            if (typeof handpose === "undefined") throw primaryError;
            legacyModel = await handpose.load();
            engine = "legacy";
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

    const fingerRaised = (kp, tipIndex, pipIndex) => kp[tipIndex].y < kp[pipIndex].y;
    const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

    const processResults = (hands) => {
        const rect = stage.getBoundingClientRect();
        landmarksContext.clearRect(0, 0, rect.width, rect.height);

        if (!hands || hands.length === 0) {
            previousPoint = null;
            smoothPoint = null;
            handIndicator.className = "hand-dot";
            handStatus.textContent = "Nenhuma mão detectada (quadros: " + frameCount + ")";
            cursor.classList.remove("visible", "drawing", "navigate");
            return;
        }

        // pontos em pixels da imagem -> posição espelhada no palco
        const kp = hands[0].keypoints;
        const vw = video.videoWidth || 640;
        const vh = video.videoHeight || 480;
        const toStage = (p) => ({ x: (1 - p.x / vw) * rect.width, y: (p.y / vh) * rect.height });

        const indexRaised = fingerRaised(kp, 8, 6);
        const middleRaised = fingerRaised(kp, 12, 10);
        // pinça: ponta do indicador perto da ponta do polegar, em relação ao tamanho da mão
        const handSize = dist(kp[0], kp[9]) || 1;
        const pinching = dist(kp[8], kp[4]) < 0.45 * handSize;

        const raw = toStage(kp[8]);
        let validPoint = true;
        if (smoothPoint) {
            const d = Math.hypot(raw.x - smoothPoint.x, raw.y - smoothPoint.y);
            if (d > 100) validPoint = false;
        }
        if (validPoint) {
            smoothPoint = smoothPoint
                ? { x: 0.4 * raw.x + 0.6 * smoothPoint.x, y: 0.4 * raw.y + 0.6 * smoothPoint.y }
                : { x: raw.x, y: raw.y };
        }
        if (!smoothPoint) return;

        cursor.style.left = `${smoothPoint.x}px`;
        cursor.style.top = `${smoothPoint.y}px`;
        cursor.classList.add("visible");

        landmarksContext.fillStyle = "rgba(54, 231, 255, 0.95)";
        kp.forEach((point) => {
            const s = toStage(point);
            landmarksContext.beginPath();
            landmarksContext.arc(s.x, s.y, 2.5, 0, Math.PI * 2);
            landmarksContext.fill();
        });

        // Desenhar: pinça OU indicador levantado (o médio levantado junto NÃO bloqueia mais —
        // com a palma aberta todos os dedos sobem e o gesto caía em "navegar" em vez de desenhar).
        const drawing = pinching || indexRaised;

        if (drawing) {
            handIndicator.className = "hand-dot drawing";
            handStatus.textContent = pinching
                ? (eraserEnabled ? "Apagando (pinça)" : "Desenhando (pinça)")
                : (eraserEnabled ? "Apagando" : "Desenhando");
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
        } else if (!indexRaised && middleRaised) {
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
            const data = probeContext.getImageData(0, 0, probeCanvas.width, probeCanvas.height).data;
            let sum = 0, n = 0;
            for (let i = 0; i < data.length; i += 256) { sum += data[i] + data[i + 1] + data[i + 2]; n++; }
            lastBrightness = Math.round(sum / (n * 3));
        } catch (e) { /* preview é diagnóstico; nunca pode quebrar o desenho */ }
    };

    const updateDiag = () => {
        if (!diagText) return;
        const backend = (typeof tf !== "undefined") ? tf.getBackend() : (backendSelect ? backendSelect.value : "—");
        const motor = engine === "hpd" ? "TFJS HandPose" : engine === "legacy" ? "TFJS handpose legado" : "—";
        const luz = lastBrightness < 0 ? "—" : lastBrightness + "/255" + (lastBrightness < 25 ? " (ESCURO DEMAIS)" : lastBrightness < 60 ? " (pouca luz)" : " (ok)");
        diagText.textContent = "Motor: " + motor + " | Backend: " + backend
            + " | Vídeo: " + video.videoWidth + "x" + video.videoHeight
            + " | Luz: " + luz + " | Quadros: " + frameCount + " | Mãos vistas: " + handsSeen
            + " | FPS: " + fps;
    };

    // Teste com foto: mesmo motor, numa foto de UMA mão só, palma aberta, fundo liso.
    // Se detectar a mão na foto, o motor funciona no aparelho e o problema é a câmera/luz.
    // Se NÃO detectar nem na foto, o problema é o motor neste aparelho.
    const testWithPhoto = async () => {
        if (photoTestRunning) return;
        photoTestRunning = true;
        if (testPhotoButton) testPhotoButton.disabled = true;
        handStatus.textContent = "Testando com foto…";
        try {
            await loadDetector();
            const img = new Image();
            img.crossOrigin = "anonymous";
            await new Promise((resolve, reject) => {
                img.onload = resolve;
                img.onerror = () => reject(new Error("Não consegui baixar a foto de teste"));
                img.src = "https://thumb.wikimedia.org/wikipedia/commons/thumb/9/9d/Palm%2C_fingers.jpg/960px-Palm%2C_fingers.jpg";
            });
            const hands = await detectOn(img);
            const n = hands.length;
            handStatus.textContent = n > 0
                ? "FOTO: mão detectada (" + n + " mão(s), " + hands[0].keypoints.length + " pontos) — o motor funciona; o problema é a câmera/luz"
                : "FOTO: nenhuma mão na foto — o motor não funciona neste aparelho/navegador";
            if (diagText) diagText.textContent += " | Foto: " + (n > 0 ? "mão OK" : "sem mão");
        } catch (e) {
            handStatus.textContent = "Teste da foto falhou: " + (e && e.message ? e.message : e);
        }
        photoTestRunning = false;
        if (testPhotoButton) testPhotoButton.disabled = false;
    };

    const refreshProbe = () => {
        if (!running) return;
        try { updateProbePreview(); updateDiag(); } catch (e) { /* diagnóstico nunca quebra o resto */ }
    };
    setInterval(refreshProbe, 500);

    const detectFrame = async () => {
        if (!running) return;
        refreshProbe();
        try {
            if (video.readyState >= 2 && (detector || legacyModel) && video.currentTime !== lastVideoTime) {
                lastVideoTime = video.currentTime;
                try {
                    const hands = await detectOn(video);
                    frameCount++;
                    const now = performance.now();
                    if (now - lastFpsAt >= 1000) {
                        fps = Math.round((frameCount - lastFpsFrames) / ((now - lastFpsAt) / 1000));
                        lastFpsAt = now;
                        lastFpsFrames = frameCount;
                    }
                    if (hands.length > 0) handsSeen++;
                    processResults(hands);
                } catch (callError) {
                    handStatus.textContent = "Erro na detecção: " + (callError && callError.message ? callError.message : callError);
                }
            }
            if (frameCount === 0 && video.videoWidth > 0) {
                handStatus.textContent = "Procurando mão… vídeo " + video.videoWidth + "x" + video.videoHeight;
            }
        } catch (detectError) {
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
            handStatus.textContent = "Inicializando TensorFlow.js HandPose";
            await loadDetector();
            resizeCanvas();
            running = true;
            lastFpsAt = performance.now();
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
    // Sem `touch-action: none` o Chrome mobile interpreta o arrastar como
    // rolagem da página e cancela o gesto. Funciona mesmo sem a câmera ligada.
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
    [stage, drawingCanvas].forEach((el) => {
        el.addEventListener("pointerdown", onPointerDown);
        el.addEventListener("pointermove", onPointerMove);
        el.addEventListener("pointerup", endPointer);
        el.addEventListener("pointercancel", endPointer);
    });
    stage.addEventListener("touchstart", (event) => { if (event.cancelable) event.preventDefault(); onPointerDown(event); }, { passive: false });
    stage.addEventListener("touchmove", (event) => { if (event.cancelable) event.preventDefault(); onPointerMove(event); }, { passive: false });
    stage.addEventListener("touchend", endPointer);

    if (testPhotoButton) testPhotoButton.addEventListener("click", testWithPhoto);
    stopButton.addEventListener("click", stopExperience);
    window.addEventListener("resize", resizeCanvas);
    resizeCanvas();
});

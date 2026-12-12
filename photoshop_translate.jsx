#target photoshop

(function () {
    var TOOL_NAME = "PSTranslate";
    var JSON_FILE_NAME = "ps_text_layers.json";
    var jsonCompatParser = null;
    var PYTHON_SCRIPT_NAME = "ps_text_translate.py";
    var CONFIG_FILE_NAME = "config.json";

    var DEBUG = false;
    var DRY_RUN = false;
    var TRANSLATED_GROUP_NAME = "PSTranslate Translated";
    var OCR_ORIGINAL_GROUP_NAME = "PSTranslate OCR Original";
    var OCR_TRANSLATED_GROUP_NAME = "PSTranslate OCR Translated";
    var OCR_LAYER_PREFIX = "PST_OCR_";
    var OCR_MAX_UPSCALE = 3;
    var OCR_TILE_SIDE = 1600;
    var PROGRESS_SCAN_END = 2;
    var PROGRESS_EXPORT_START = 2;
    var PROGRESS_EXPORT_END = 12;
    var PROGRESS_TRANSLATE_START = 12;
    var PROGRESS_TRANSLATE_END = 85;
    var PROGRESS_APPLY_START = 85;
    var PROGRESS_APPLY_END = 100;

    function pad2(value) {
        return value < 10 ? "0" + value : String(value);
    }

    function isoNow() {
        var d = new Date();
        return d.getUTCFullYear() + "-" +
            pad2(d.getUTCMonth() + 1) + "-" +
            pad2(d.getUTCDate()) + "T" +
            pad2(d.getUTCHours()) + ":" +
            pad2(d.getUTCMinutes()) + ":" +
            pad2(d.getUTCSeconds()) + "Z";
    }

    function ensureFolder(folder) {
        if (!folder.exists && !folder.create()) {
            throw new Error("Could not create folder: " + folder.fsName);
        }
        return folder;
    }

    function getDataFolder() {
        return ensureFolder(new Folder(Folder.temp.fsName + "/PSTranslate"));
    }

    function createRunToken() {
        return String(new Date().getTime()) + "_" + String(Math.floor(Math.random() * 1000000));
    }

    function getRunFile(stem, extension, runToken) {
        var suffix = runToken ? "_" + runToken : "";
        return new File(getDataFolder().fsName + "/" + stem + suffix + extension);
    }

    function getDefaultJsonFile(runToken) {
        if (!runToken) {
            return new File(getDataFolder().fsName + "/" + JSON_FILE_NAME);
        }
        return getRunFile("ps_text_layers", ".json", runToken);
    }

    function getOcrManifestFile(runToken) {
        return getRunFile("ocr_manifest", ".json", runToken);
    }

    function getExitCodeFile(runToken) {
        return getRunFile("python_exit_code", ".txt", runToken);
    }

    function getProgressFile(runToken) {
        return getRunFile("python_progress", ".json", runToken);
    }

    function getRunnerBatFile(runToken) {
        return getRunFile("run_ps_text_translate", ".bat", runToken);
    }

    function getRunnerVbsFile(runToken) {
        return getRunFile("run_ps_text_translate", ".vbs", runToken);
    }

    function getScriptFolder() {
        try {
            if ($.fileName) {
                return new File($.fileName).parent;
            }
        } catch (e) {
        }
        return getDataFolder();
    }

    function getLogFile() {
        var logFolder = new Folder(getScriptFolder().fsName + "/logs");
        try {
            ensureFolder(logFolder);
            return new File(logFolder.fsName + "/photoshop_jsx.log");
        } catch (e) {
            return new File(getDataFolder().fsName + "/photoshop_jsx.log");
        }
    }

    function log(message) {
        try {
            var file = getLogFile();
            file.encoding = "UTF8";
            file.open("a");
            file.writeln(isoNow() + " [translate] " + message);
            file.close();
        } catch (e) {
        }
    }

    function repeatChar(ch, count) {
        var s = "";
        for (var i = 0; i < count; i++) {
            s += ch;
        }
        return s;
    }

    function jsonEscape(value) {
        var s = String(value);
        var out = "";
        for (var i = 0; i < s.length; i++) {
            var c = s.charAt(i);
            var code = s.charCodeAt(i);
            if (c === "\"") {
                out += "\\\"";
            } else if (c === "\\") {
                out += "\\\\";
            } else if (c === "\b") {
                out += "\\b";
            } else if (c === "\f") {
                out += "\\f";
            } else if (c === "\n") {
                out += "\\n";
            } else if (c === "\r") {
                out += "\\r";
            } else if (c === "\t") {
                out += "\\t";
            } else if (code < 32) {
                var hex = code.toString(16);
                out += "\\u" + repeatChar("0", 4 - hex.length) + hex;
            } else {
                out += c;
            }
        }
        return out;
    }

    function jsonStringify(value) {
        if (value === null) {
            return "null";
        }
        var t = typeof value;
        if (t === "string") {
            return "\"" + jsonEscape(value) + "\"";
        }
        if (t === "number") {
            return isFinite(value) ? String(value) : "null";
        }
        if (t === "boolean") {
            return value ? "true" : "false";
        }
        if (value instanceof Array) {
            var items = [];
            for (var i = 0; i < value.length; i++) {
                items.push(jsonStringify(value[i]));
            }
            return "[" + items.join(",") + "]";
        }
        var pairs = [];
        for (var k in value) {
            if (value.hasOwnProperty && !value.hasOwnProperty(k)) {
                continue;
            }
            pairs.push("\"" + jsonEscape(k) + "\":" + jsonStringify(value[k]));
        }
        return "{" + pairs.join(",") + "}";
    }

    // PST_JSON_COMPAT_START
    function createJsonCompatParser() {
        function parse(text) {
            var source = String(text);
            var index = 0;
            var length = source.length;

            function fail(message) {
                throw new Error("Invalid JSON at character " + index + ": " + message);
            }

            function isWhitespace(ch) {
                if (!ch) {
                    return false;
                }
                return ch === " " || ch === "\t" || ch === "\r" || ch === "\n" ||
                    ch.charCodeAt(0) === 0xFEFF;
            }

            function skipWhitespace() {
                while (index < length && isWhitespace(source.charAt(index))) {
                    index++;
                }
            }

            function parseString() {
                if (source.charAt(index) !== "\"") {
                    fail("Expected string.");
                }
                index++;

                var result = "";
                while (index < length) {
                    var ch = source.charAt(index++);
                    if (ch === "\"") {
                        return result;
                    }
                    if (ch === "\\") {
                        if (index >= length) {
                            fail("Unterminated escape sequence.");
                        }
                        var escape = source.charAt(index++);
                        if (escape === "\"" || escape === "\\" || escape === "/") {
                            result += escape;
                        } else if (escape === "b") {
                            result += "\b";
                        } else if (escape === "f") {
                            result += "\f";
                        } else if (escape === "n") {
                            result += "\n";
                        } else if (escape === "r") {
                            result += "\r";
                        } else if (escape === "t") {
                            result += "\t";
                        } else if (escape === "u") {
                            if (index + 4 > length) {
                                fail("Incomplete Unicode escape.");
                            }
                            var hex = source.substr(index, 4);
                            if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
                                fail("Invalid Unicode escape.");
                            }
                            result += String.fromCharCode(parseInt(hex, 16));
                            index += 4;
                        } else {
                            fail("Invalid escape sequence.");
                        }
                    } else {
                        if (ch.charCodeAt(0) < 32) {
                            fail("Unescaped control character in string.");
                        }
                        result += ch;
                    }
                }

                fail("Unterminated string.");
            }

            function parseNumber() {
                var match = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+\-]?[0-9]+)?/.exec(
                    source.substring(index)
                );
                if (!match) {
                    fail("Invalid number.");
                }
                index += match[0].length;
                var value = Number(match[0]);
                if (!isFinite(value)) {
                    fail("Number is outside the supported range.");
                }
                return value;
            }

            function parseLiteral(literal, value) {
                if (source.substr(index, literal.length) !== literal) {
                    fail("Expected " + literal + ".");
                }
                index += literal.length;
                return value;
            }

            function parseArray() {
                var result = [];
                index++;
                skipWhitespace();
                if (source.charAt(index) === "]") {
                    index++;
                    return result;
                }

                while (index < length) {
                    result.push(parseValue());
                    skipWhitespace();
                    var ch = source.charAt(index++);
                    if (ch === "]") {
                        return result;
                    }
                    if (ch !== ",") {
                        fail("Expected comma or closing bracket.");
                    }
                    skipWhitespace();
                }

                fail("Unterminated array.");
            }

            function parseObject() {
                var result = {};
                var keys = [];
                index++;
                skipWhitespace();
                if (source.charAt(index) === "}") {
                    index++;
                    return result;
                }

                while (index < length) {
                    var key = parseString();
                    if (key === "__proto__" || key === "prototype" || key === "constructor") {
                        fail("Unsafe object key.");
                    }
                    for (var i = 0; i < keys.length; i++) {
                        if (keys[i] === key) {
                            fail("Duplicate object key: " + key);
                        }
                    }
                    keys.push(key);

                    skipWhitespace();
                    if (source.charAt(index++) !== ":") {
                        fail("Expected colon after object key.");
                    }
                    result[key] = parseValue();

                    skipWhitespace();
                    var ch = source.charAt(index++);
                    if (ch === "}") {
                        return result;
                    }
                    if (ch !== ",") {
                        fail("Expected comma or closing brace.");
                    }
                    skipWhitespace();
                }

                fail("Unterminated object.");
            }

            function parseValue() {
                skipWhitespace();
                if (index >= length) {
                    fail("Unexpected end of input.");
                }

                var ch = source.charAt(index);
                if (ch === "\"") {
                    return parseString();
                }
                if (ch === "{") {
                    return parseObject();
                }
                if (ch === "[") {
                    return parseArray();
                }
                if (ch === "t") {
                    return parseLiteral("true", true);
                }
                if (ch === "f") {
                    return parseLiteral("false", false);
                }
                if (ch === "n") {
                    return parseLiteral("null", null);
                }
                if (ch === "-" || (ch >= "0" && ch <= "9")) {
                    return parseNumber();
                }

                fail("Unexpected token.");
            }

            var result = parseValue();
            skipWhitespace();
            if (index !== length) {
                fail("Unexpected trailing content.");
            }
            return result;
        }

        return {
            parse: parse
        };
    }
    // PST_JSON_COMPAT_END

    function parseJson(text) {
        if (typeof JSON !== "undefined" && JSON.parse) {
            return JSON.parse(text);
        }
        if (!jsonCompatParser) {
            jsonCompatParser = createJsonCompatParser();
        }
        return jsonCompatParser.parse(text);
    }

    function readTextFile(file) {
        file.encoding = "UTF8";
        if (!file.open("r")) {
            throw new Error("Could not open file: " + file.fsName);
        }
        try {
            return file.read();
        } finally {
            file.close();
        }
    }

    function readJson(file) {
        return parseJson(readTextFile(file));
    }

    function writeJson(file, payload) {
        file.encoding = "UTF8";
        if (!file.open("w")) {
            throw new Error("Could not open JSON for writing: " + file.fsName);
        }
        try {
            file.write(jsonStringify(payload));
        } finally {
            file.close();
        }
    }

    function quoteArg(value) {
        return "\"" + String(value).replace(/"/g, "\\\"") + "\"";
    }

    function quoteVbsString(value) {
        return "\"" + String(value).replace(/"/g, "\"\"") + "\"";
    }

    function writeTextFile(file, text) {
        file.encoding = "UTF8";
        if (!file.open("w")) {
            throw new Error("Could not open file for writing: " + file.fsName);
        }
        try {
            file.write(text);
        } finally {
            file.close();
        }
    }

    function waitForFile(file, timeoutMs) {
        var started = new Date().getTime();
        while (!file.exists) {
            if (new Date().getTime() - started > timeoutMs) {
                return false;
            }
            $.sleep(250);
        }
        return true;
    }

    function formatDuration(seconds) {
        if (seconds === null || typeof seconds === "undefined" || isNaN(Number(seconds))) {
            return "calculating";
        }
        var value = Math.max(0, Math.round(Number(seconds)));
        var minutes = Math.floor(value / 60);
        var remainder = value % 60;
        if (minutes <= 0) {
            return remainder + "s";
        }
        return minutes + "m " + (remainder < 10 ? "0" + remainder : remainder) + "s";
    }

    function elapsedSecondsSince(startedAt) {
        return Math.max(0, (new Date().getTime() - startedAt) / 1000);
    }

    function createProgressWindow(total) {
        var win = new Window("palette", "PSTranslate");
        win.orientation = "column";
        win.alignChildren = "fill";
        win.margins = 14;

        var title = win.add("statictext", undefined, "Processing text layers...");
        var bar = win.add("progressbar", undefined, 0, 100);
        bar.preferredSize = [420, 18];
        var detail = win.add("statictext", undefined, "Starting...");
        var eta = win.add("statictext", undefined, "Progress: 0% | Elapsed: 0s | ETA: calculating");

        win.show();
        win.update();

        return {
            window: win,
            title: title,
            bar: bar,
            detail: detail,
            eta: eta,
            startedAt: new Date().getTime(),
            displayPercent: 0,
            targetPercent: 0,
            message: "Starting...",
            current: 0,
            total: total || 0,
            etaSeconds: null
        };
    }

    function renderProgressWindow(progressWindow) {
        if (!progressWindow) {
            return;
        }

        var percent = Number(progressWindow.displayPercent);
        if (isNaN(percent)) {
            percent = 0;
        }
        percent = Math.max(0, Math.min(100, percent));

        var lines = [];
        if (progressWindow.total > 0) {
            lines.push("Items: " + progressWindow.current + "/" + progressWindow.total);
        }
        lines.push("Progress: " + Math.round(percent) + "%");
        lines.push("Elapsed: " + formatDuration(elapsedSecondsSince(progressWindow.startedAt)));
        lines.push("ETA: " + formatDuration(progressWindow.etaSeconds));

        progressWindow.bar.value = percent;
        progressWindow.detail.text = progressWindow.message || "Working...";
        progressWindow.eta.text = lines.join(" | ");
        progressWindow.window.update();
    }

    function tickProgressWindow(progressWindow, force) {
        if (!progressWindow) {
            return;
        }

        var target = Math.max(0, Math.min(100, Number(progressWindow.targetPercent)));
        if (isNaN(target)) {
            target = 0;
        }

        if (force) {
            progressWindow.displayPercent = target;
        } else if (progressWindow.displayPercent < target) {
            var gap = target - progressWindow.displayPercent;
            var step = Math.max(0.25, Math.min(6, gap * 0.25));
            progressWindow.displayPercent = Math.min(target, progressWindow.displayPercent + step);
        } else if (progressWindow.displayPercent > target) {
            progressWindow.displayPercent = target;
        }

        renderProgressWindow(progressWindow);
    }

    function setProgressTarget(progressWindow, percent, message, current, total, etaSeconds, force) {
        if (!progressWindow) {
            return;
        }

        var target = Number(percent);
        if (isNaN(target)) {
            target = progressWindow.targetPercent;
        }
        target = Math.max(0, Math.min(100, target));

        if (force || target > progressWindow.targetPercent) {
            progressWindow.targetPercent = target;
        }
        if (message) {
            progressWindow.message = String(message);
        }
        if (typeof current !== "undefined" && current !== null && !isNaN(Number(current))) {
            progressWindow.current = Math.max(0, Math.round(Number(current)));
        }
        if (typeof total !== "undefined" && total !== null && !isNaN(Number(total))) {
            progressWindow.total = Math.max(0, Math.round(Number(total)));
        }
        progressWindow.etaSeconds = etaSeconds;
        tickProgressWindow(progressWindow, force);
    }

    function closeProgressWindow(progressWindow) {
        if (!progressWindow) {
            return;
        }
        try {
            progressWindow.window.close();
        } catch (closeError) {
            log("Could not close progress window: " + closeError);
        }
    }

    function readProgress(progressFile) {
        try {
            if (!progressFile.exists) {
                return null;
            }
            return readJson(progressFile);
        } catch (e) {
            log("Could not read progress JSON: " + e);
            return null;
        }
    }

    function countTextLayersInJsonFile(jsonFile) {
        try {
            var payload = readJson(jsonFile);
            if (payload && payload.layers && payload.layers.length) {
                return payload.layers.length;
            }
        } catch (e) {
            log("Could not read text layer count: " + e);
        }
        return 0;
    }

    function mapRange(value, sourceStart, sourceEnd, targetStart, targetEnd) {
        var ratio = 0;
        if (sourceEnd !== sourceStart) {
            ratio = (value - sourceStart) / (sourceEnd - sourceStart);
        }
        ratio = Math.max(0, Math.min(1, ratio));
        return targetStart + (targetEnd - targetStart) * ratio;
    }

    function pythonCreepPercent(waitStartedAt) {
        var elapsed = elapsedSecondsSince(waitStartedAt);
        var ratio = Math.min(0.65, (elapsed / 180) * 0.65);
        return PROGRESS_TRANSLATE_START +
            (PROGRESS_TRANSLATE_END - PROGRESS_TRANSLATE_START) * ratio;
    }

    function updatePythonProgress(progressWindow, progress, waitStartedAt) {
        if (!progressWindow || !progress) {
            return;
        }

        var percent = Number(progress.percent);
        if (isNaN(percent)) {
            percent = 0;
        }
        var globalPercent = mapRange(
            percent,
            0,
            100,
            PROGRESS_TRANSLATE_START,
            PROGRESS_TRANSLATE_END
        );
        if (!progress.done) {
            globalPercent = Math.max(globalPercent, pythonCreepPercent(waitStartedAt));
        } else {
            globalPercent = PROGRESS_TRANSLATE_END;
        }

        setProgressTarget(
            progressWindow,
            globalPercent,
            progress.message || progress.stage || "Translating text layers...",
            progress.current,
            progress.total,
            progress.etaSeconds,
            false
        );
    }

    function waitForPythonProcess(exitCodeFile, progressFile, progressWindow) {
        var started = new Date().getTime();
        var sawProgress = false;
        var loggedMissingProgress = false;
        var progress;

        while (!exitCodeFile.exists) {
            progress = readProgress(progressFile);
            if (progress) {
                sawProgress = true;
                updatePythonProgress(progressWindow, progress, started);
            } else if (progressWindow) {
                setProgressTarget(
                    progressWindow,
                    pythonCreepPercent(started),
                    "Waiting for Python translation...",
                    progressWindow.current,
                    progressWindow.total,
                    null,
                    false
                );
            }

            if (!sawProgress && !loggedMissingProgress && new Date().getTime() - started > 60000) {
                loggedMissingProgress = true;
                log("No Python progress file update after 60 seconds; continuing to wait for exit code.");
            }

            if (!sawProgress && new Date().getTime() - started > 120000) {
                throw new Error("Python did not create a progress file within 2 minutes.");
            }

            if (new Date().getTime() - started > 21600000) {
                throw new Error("Python translation timed out after 6 hours.");
            }

            $.sleep(500);
        }

        progress = readProgress(progressFile);
        if (progress) {
            updatePythonProgress(progressWindow, progress, started);
        }
    }

    function removeTempFile(file, description) {
        try {
            if (file.exists) {
                file.remove();
            }
        } catch (e) {
            log("Could not remove " + description + ": " + e);
        }
    }

    function cleanupPythonRunnerFiles(exitCodeFile, runnerBatFile, runnerVbsFile, progressFile) {
        removeTempFile(exitCodeFile, "Python exit-code file");
        removeTempFile(runnerBatFile, "runner bat file");
        removeTempFile(runnerVbsFile, "runner vbs file");
        if (!DEBUG) {
            removeTempFile(progressFile, "progress file");
        }
    }

    function getLayerId(layer) {
        try {
            if (typeof layer.id !== "undefined") {
                return Number(layer.id);
            }
        } catch (e) {
        }

        var doc = app.activeDocument;
        var oldLayer = doc.activeLayer;
        try {
            doc.activeLayer = layer;
            var ref = new ActionReference();
            ref.putEnumerated(charIDToTypeID("Lyr "), charIDToTypeID("Ordn"), charIDToTypeID("Trgt"));
            var desc = executeActionGet(ref);
            return desc.getInteger(stringIDToTypeID("layerID"));
        } finally {
            try {
                doc.activeLayer = oldLayer;
            } catch (ignored) {
            }
        }
    }

    function makeLayerPath(parts, layerName) {
        var copy = [];
        for (var i = 0; i < parts.length; i++) {
            copy.push(parts[i]);
        }
        copy.push(layerName);
        return copy.join(" / ");
    }

    function countTextLayers(container) {
        var count = 0;
        for (var i = 0; i < container.layers.length; i++) {
            var layer = container.layers[i];
            if (layer.typename === "LayerSet") {
                count += countTextLayers(layer);
            } else if (layer.typename === "ArtLayer" && layer.kind === LayerKind.TEXT) {
                count++;
            }
        }
        return count;
    }

    function updateExportProgress(progressWindow, progressState, layerName) {
        if (!progressWindow || !progressState || progressState.total <= 0) {
            return;
        }
        var percent = mapRange(
            progressState.count,
            0,
            progressState.total,
            PROGRESS_EXPORT_START,
            PROGRESS_EXPORT_END
        );
        setProgressTarget(
            progressWindow,
            percent,
            "Reading text layer: " + layerName,
            progressState.count,
            progressState.total,
            null,
            false
        );
    }

    function collectTextLayers(container, pathParts, result, progressWindow, progressState) {
        for (var i = 0; i < container.layers.length; i++) {
            var layer = container.layers[i];
            if (layer.typename === "LayerSet") {
                var nextPath = [];
                for (var p = 0; p < pathParts.length; p++) {
                    nextPath.push(pathParts[p]);
                }
                nextPath.push(layer.name);
                collectTextLayers(layer, nextPath, result, progressWindow, progressState);
            } else if (layer.typename === "ArtLayer" && layer.kind === LayerKind.TEXT) {
                var layerInfo = {
                    layerId: getLayerId(layer),
                    layerName: layer.name,
                    layerPath: makeLayerPath(pathParts, layer.name),
                    originalText: "",
                    translatedText: "",
                    status: "pending",
                    error: ""
                };
                try {
                    layerInfo.originalText = layer.textItem.contents;
                } catch (e) {
                    layerInfo.status = "export_error";
                    layerInfo.error = String(e);
                    log("Failed reading text for layer " + layerInfo.layerId + ": " + e);
                }
                result.push(layerInfo);
                if (progressState) {
                    progressState.count++;
                    updateExportProgress(progressWindow, progressState, layer.name);
                }
            }
        }
    }

    function collectTextLayerMap(container, result) {
        for (var i = 0; i < container.layers.length; i++) {
            var layer = container.layers[i];
            if (layer.typename === "LayerSet") {
                collectTextLayerMap(layer, result);
            } else if (layer.typename === "ArtLayer" && layer.kind === LayerKind.TEXT) {
                result[String(getLayerId(layer))] = layer;
            }
        }
    }

    function getDocumentPath(doc) {
        try {
            return doc.fullName.fsName;
        } catch (e) {
            return "";
        }
    }

    function getDocumentId(doc) {
        try {
            if (typeof doc.id !== "undefined") {
                return Number(doc.id);
            }
        } catch (e1) {
        }
        try {
            var ref = new ActionReference();
            ref.putProperty(charIDToTypeID("Prpr"), stringIDToTypeID("documentID"));
            ref.putEnumerated(charIDToTypeID("Dcmn"), charIDToTypeID("Ordn"), charIDToTypeID("Trgt"));
            var desc = executeActionGet(ref);
            return desc.getInteger(stringIDToTypeID("documentID"));
        } catch (e2) {
            return null;
        }
    }

    function normalizeDocumentPath(value) {
        return String(value || "").replace(/\//g, "\\").toLowerCase();
    }

    function assertDocumentMatches(meta, doc) {
        var expectedPath = String(meta.documentPath || "");
        var actualPath = getDocumentPath(doc);
        var expectedName = String(meta.documentName || "");
        var expectedId = meta.documentId;
        var actualId = getDocumentId(doc);

        if (expectedPath) {
            if (!actualPath || normalizeDocumentPath(expectedPath) !== normalizeDocumentPath(actualPath)) {
                throw new Error("Translation JSON belongs to a different Photoshop document: " + expectedPath);
            }
        } else if (expectedId !== null && typeof expectedId !== "undefined" &&
                actualId !== null && String(expectedId) !== String(actualId)) {
            throw new Error("Translation JSON belongs to a different unsaved Photoshop document.");
        }

        if (expectedName && toLowerText(expectedName) !== toLowerText(doc.name)) {
            throw new Error("Translation JSON document name does not match the active document.");
        }
    }

    function exportDocumentText(doc, jsonFile, progressWindow, totalTextLayers) {
        var layers = [];
        var progressState = {
            count: 0,
            total: totalTextLayers || 0
        };
        collectTextLayers(doc, [], layers, progressWindow, progressState);

        var payload = {
            meta: {
                schemaVersion: 2,
                tool: TOOL_NAME,
                documentName: doc.name,
                documentPath: getDocumentPath(doc),
                documentId: getDocumentId(doc),
                exportedAt: isoNow(),
                tempJson: jsonFile.fsName,
                debug: DEBUG,
                dryRun: DRY_RUN,
                oneClick: true,
                photoshopVersion: app.version
            },
            layers: layers
        };

        writeJson(jsonFile, payload);
        setProgressTarget(
            progressWindow,
            PROGRESS_EXPORT_END,
            "Text layer export complete.",
            layers.length,
            totalTextLayers || layers.length,
            null,
            true
        );
        log("Exported " + layers.length + " text layer(s) to " + jsonFile.fsName);
        return layers.length;
    }

    function toLowerText(value) {
        try {
            return String(value).toLowerCase();
        } catch (e) {
            return "";
        }
    }

    function getFontField(font, fieldName) {
        try {
            return String(font[fieldName]);
        } catch (e) {
            return "";
        }
    }

    function fontMatchesYaHei(font, exactOnly) {
        var name = getFontField(font, "name");
        var family = getFontField(font, "family");
        var postScriptName = getFontField(font, "postScriptName");
        var hay = toLowerText(name + " " + family + " " + postScriptName);
        var hasYaHei = hay.indexOf("microsoft yahei") >= 0 ||
            hay.indexOf("microsoftyahei") >= 0 ||
            hay.indexOf("微软雅黑") >= 0;
        if (!hasYaHei) {
            return false;
        }
        if (!exactOnly) {
            return true;
        }
        return hay.indexOf("microsoft yahei ui") < 0 && hay.indexOf("microsoftyaheiui") < 0;
    }

    function findMicrosoftYaHeiFont() {
        var fallback = null;
        for (var pass = 0; pass < 2; pass++) {
            for (var i = 0; i < app.fonts.length; i++) {
                var font = app.fonts[i];
                if (!fontMatchesYaHei(font, pass === 0)) {
                    continue;
                }
                var postScriptName = getFontField(font, "postScriptName");
                var name = getFontField(font, "name");
                var style = toLowerText(getFontField(font, "style") + " " + name + " " + postScriptName);
                var candidate = postScriptName || name;
                if (!candidate) {
                    continue;
                }
                if (style.indexOf("regular") >= 0 || style.indexOf("normal") >= 0) {
                    return candidate;
                }
                if (fallback === null) {
                    fallback = candidate;
                }
            }
        }
        return fallback;
    }

    function applyTranslatedCopy(layer, translatedText, yaHeiFontName) {
        // Keep the original text layer intact but hidden, and put the translation
        // into a duplicate placed directly above it.
        var originalDisplayDialogs = app.displayDialogs;
        var translatedLayer = null;
        var originalVisible = layer.visible !== false;

        try {
            app.displayDialogs = DialogModes.NO;

            translatedLayer = layer.duplicate();
            // Do not write size/color/position/alignment back here. In some PSDs,
            // Photoshop recomposes transformed type layers when those setters run.
            if (yaHeiFontName) {
                translatedLayer.textItem.font = yaHeiFontName;
            }
            translatedLayer.textItem.contents = String(translatedText);
            translatedLayer.name = String(translatedText).replace(/\r/g, " ").substr(0, 60);
            translatedLayer.visible = originalVisible;
            layer.visible = false;
            return translatedLayer;
        } catch (e) {
            // Do not leave a half-written duplicate or a hidden original behind.
            if (translatedLayer) {
                try {
                    translatedLayer.remove();
                } catch (removeError) {
                    log("Could not remove the failed translated layer: " + removeError);
                }
            }
            try {
                layer.visible = originalVisible;
            } catch (restoreError) {
                log("Could not restore original layer visibility: " + restoreError);
            }
            throw e;
        } finally {
            app.displayDialogs = originalDisplayDialogs;
        }
    }

    function applyFontOnly(layer, yaHeiFontName) {
        var originalDisplayDialogs = app.displayDialogs;
        try {
            app.displayDialogs = DialogModes.NO;
            layer.textItem.font = yaHeiFontName;
        } finally {
            app.displayDialogs = originalDisplayDialogs;
        }
    }

    function runPythonTranslation(jsonFile, progressWindow, runToken, ocrMode) {
        var scriptFolder = getScriptFolder();
        var pythonScript = new File(scriptFolder.fsName + "/" + PYTHON_SCRIPT_NAME);
        var configFile = new File(scriptFolder.fsName + "/" + CONFIG_FILE_NAME);
        var exitCodeFile = getExitCodeFile(runToken);
        var progressFile = getProgressFile(runToken);
        var runnerBatFile = getRunnerBatFile(runToken);
        var runnerVbsFile = getRunnerVbsFile(runToken);

        if (!pythonScript.exists) {
            throw new Error("Python script was not found: " + pythonScript.fsName);
        }
        if (!configFile.exists) {
            throw new Error("config.json was not found: " + configFile.fsName);
        }

        try {
            if (exitCodeFile.exists) {
                exitCodeFile.remove();
            }
            if (progressFile.exists) {
                progressFile.remove();
            }
        } catch (removeOldExitCodeError) {
            log("Could not remove old temp status file: " + removeOldExitCodeError);
        }

        var pythonArgs = quoteArg(pythonScript.fsName) +
            " --json " + quoteArg(jsonFile.fsName) +
            " --config " + quoteArg(configFile.fsName) +
            " --progress " + quoteArg(progressFile.fsName);

        if (DEBUG) {
            pythonArgs += " --debug";
        }
        if (DRY_RUN) {
            pythonArgs += " --dry-run";
        }
        if (ocrMode) {
            pythonArgs += " --ocr";
        }

        var batLines = [];
        batLines.push("@echo off");
        batLines.push("setlocal");
        batLines.push("cd /d " + quoteArg(scriptFolder.fsName));
        batLines.push("where py >nul 2>nul");
        batLines.push("if \"%ERRORLEVEL%\"==\"0\" goto use_py");
        batLines.push("where python >nul 2>nul");
        batLines.push("if not \"%ERRORLEVEL%\"==\"0\" goto no_python");
        batLines.push("  python " + pythonArgs);
        batLines.push("  set \"PST_EXIT=%ERRORLEVEL%\"");
        batLines.push("  goto done");
        batLines.push(":use_py");
        batLines.push("  py -3 " + pythonArgs);
        batLines.push("  set \"PST_EXIT=%ERRORLEVEL%\"");
        batLines.push("  goto done");
        batLines.push(":no_python");
        batLines.push("  set \"PST_EXIT=9009\"");
        batLines.push(":done");
        batLines.push("echo %PST_EXIT% > " + quoteArg(exitCodeFile.fsName));
        batLines.push("exit /b %PST_EXIT%");

        writeTextFile(runnerBatFile, batLines.join("\r\n") + "\r\n");

        var vbsLines = [];
        vbsLines.push("Set shell = CreateObject(\"WScript.Shell\")");
        vbsLines.push("shell.Run \"\"\"\" & " + quoteVbsString(runnerBatFile.fsName) + " & \"\"\"\", 0, False");
        writeTextFile(runnerVbsFile, vbsLines.join("\r\n") + "\r\n");

        var command = "wscript.exe " + quoteArg(runnerVbsFile.fsName);
        log("Running hidden Python translation via: " + runnerVbsFile.fsName);

        try {
            setProgressTarget(
                progressWindow,
                PROGRESS_TRANSLATE_START,
                "Starting Python translation...",
                0,
                countTextLayersInJsonFile(jsonFile),
                null,
                true
            );
            app.system(command);

            waitForPythonProcess(exitCodeFile, progressFile, progressWindow);

            var exitText = readTextFile(exitCodeFile).replace(/^\s+|\s+$/g, "");
            var exitCode = Number(exitText);
            if (isNaN(exitCode)) {
                log("Could not parse Python exit code: " + exitText);
                return 1;
            }

            log("Python translation exit code: " + exitCode);
            return exitCode;
        } finally {
            cleanupPythonRunnerFiles(exitCodeFile, runnerBatFile, runnerVbsFile, progressFile);
        }
    }

    function applyTranslatedText(doc, jsonFile, progressWindow, targetGroupName) {
        var payload = readJson(jsonFile);
        var meta = payload.meta || {};
        assertDocumentMatches(meta, doc);
        var debug = meta.debug === true;
        var dryRun = meta.dryRun === true;
        var yaHeiFontName = findMicrosoftYaHeiFont();

        if (!yaHeiFontName && !dryRun) {
            alert("Microsoft YaHei was not found in Photoshop fonts.\nTranslated text will be applied, but fonts will not be forced.");
            log("Microsoft YaHei font was not found. Font replacement disabled.");
        }

        var layerMap = {};
        collectTextLayerMap(doc, layerMap);

        var groupName = targetGroupName || TRANSLATED_GROUP_NAME;
        var translatedGroup = null;

        var applied = 0;
        var fontOnly = 0;
        var skipped = 0;
        var failed = 0;
        var hadLayerErrors = false;
        var layers = payload.layers || [];
        var appliedLayerIds = {};
        var appliedTargetLayerIds = {};

        setProgressTarget(
            progressWindow,
            PROGRESS_APPLY_START,
            "Preparing to replace text layers...",
            0,
            layers.length,
            null,
            true
        );

        for (var i = 0; i < layers.length; i++) {
            var item = layers[i];
            var layerId = String(item.layerId);
            var shouldApplyFontOnly = item.status === "skipped" && !dryRun && !!yaHeiFontName &&
                (item.skipReason === "empty_text" || item.skipReason === "non_translatable");

            if (item.status !== "translated" && !shouldApplyFontOnly) {
                skipped++;
                if (item.status === "error" || item.status === "apply_error" || item.error) {
                    hadLayerErrors = true;
                }
                setProgressTarget(
                    progressWindow,
                    mapRange(i + 1, 0, layers.length, PROGRESS_APPLY_START, PROGRESS_APPLY_END),
                    "Skipping text layer: " + (item.layerName || layerId),
                    i + 1,
                    layers.length,
                    null,
                    false
                );
                continue;
            }

            if (dryRun) {
                skipped++;
                item.status = "dry-run";
                setProgressTarget(
                    progressWindow,
                    mapRange(i + 1, 0, layers.length, PROGRESS_APPLY_START, PROGRESS_APPLY_END),
                    "Dry-run checked text layer: " + (item.layerName || layerId),
                    i + 1,
                    layers.length,
                    null,
                    false
                );
                continue;
            }

            if (!shouldApplyFontOnly && typeof item.translatedText !== "string") {
                failed++;
                hadLayerErrors = true;
                item.status = "apply_error";
                item.error = "translatedText must be a string.";
                log("Invalid translatedText for layer " + layerId + ".");
                setProgressTarget(
                    progressWindow,
                    mapRange(i + 1, 0, layers.length, PROGRESS_APPLY_START, PROGRESS_APPLY_END),
                    "Skipping invalid translation: " + (item.layerName || layerId),
                    i + 1,
                    layers.length,
                    null,
                    false
                );
                continue;
            }

            var layer = layerMap[layerId];
            if (!layer) {
                failed++;
                hadLayerErrors = true;
                item.status = "apply_error";
                item.error = "Layer not found in active document.";
                log("Layer not found: " + layerId + " (" + item.layerPath + ")");
                setProgressTarget(
                    progressWindow,
                    mapRange(i + 1, 0, layers.length, PROGRESS_APPLY_START, PROGRESS_APPLY_END),
                    "Text layer not found: " + (item.layerName || layerId),
                    i + 1,
                    layers.length,
                    null,
                    false
                );
                continue;
            }

            var targetLayerId = "";
            try {
                targetLayerId = String(getLayerId(layer));
            } catch (targetIdError) {
                failed++;
                item.status = "apply_error";
                item.error = "Could not verify target layerId: " + targetIdError;
                hadLayerErrors = true;
                log("Could not verify target layerId for " + layerId + " (" + item.layerPath + "): " + targetIdError);
                setProgressTarget(
                    progressWindow,
                    mapRange(i + 1, 0, layers.length, PROGRESS_APPLY_START, PROGRESS_APPLY_END),
                    "Skipping unverifiable text layer: " + (item.layerName || layerId),
                    i + 1,
                    layers.length,
                    null,
                    false
                );
                continue;
            }
            if (targetLayerId !== layerId) {
                failed++;
                item.status = "apply_error";
                item.error = "Layer mapping mismatch. Expected layerId " + layerId + ", got " + targetLayerId + ".";
                hadLayerErrors = true;
                log("Layer mapping mismatch: expected " + layerId + ", got " + targetLayerId + " (" + item.layerPath + ")");
                setProgressTarget(
                    progressWindow,
                    mapRange(i + 1, 0, layers.length, PROGRESS_APPLY_START, PROGRESS_APPLY_END),
                    "Skipping mismatched text layer: " + (item.layerName || layerId),
                    i + 1,
                    layers.length,
                    null,
                    false
                );
                continue;
            }

            if (appliedLayerIds[layerId]) {
                failed++;
                item.status = "apply_error";
                item.error = "Duplicate layerId was already applied in this run.";
                hadLayerErrors = true;
                log("Duplicate layerId skipped during apply: " + layerId + " (" + item.layerPath + ")");
                setProgressTarget(
                    progressWindow,
                    mapRange(i + 1, 0, layers.length, PROGRESS_APPLY_START, PROGRESS_APPLY_END),
                    "Skipping duplicate text layer: " + (item.layerName || layerId),
                    i + 1,
                    layers.length,
                    null,
                    false
                );
                continue;
            }

            if (appliedTargetLayerIds[targetLayerId]) {
                failed++;
                item.status = "apply_error";
                item.error = "Target Photoshop layer was already applied in this run.";
                hadLayerErrors = true;
                log("Duplicate target layer skipped during apply: " + targetLayerId + " (" + item.layerPath + ")");
                setProgressTarget(
                    progressWindow,
                    mapRange(i + 1, 0, layers.length, PROGRESS_APPLY_START, PROGRESS_APPLY_END),
                    "Skipping duplicate target layer: " + (item.layerName || layerId),
                    i + 1,
                    layers.length,
                    null,
                    false
                );
                continue;
            }

            try {
                if (shouldApplyFontOnly) {
                    applyFontOnly(layer, yaHeiFontName);
                    item.status = "font_applied";
                    fontOnly++;
                } else {
                    var newLayer = applyTranslatedCopy(layer, item.translatedText, yaHeiFontName);
                    if (!translatedGroup) {
                        translatedGroup = findOrCreateLayerSet(doc, groupName);
                    }
                    if (newLayer) {
                        try {
                            newLayer.move(translatedGroup, ElementPlacement.PLACEATBEGINNING);
                        } catch (moveError) {
                            log("Could not move translated layer into group: " + moveError);
                        }
                    }
                    item.status = "applied";
                    applied++;
                }
                item.error = "";
                appliedLayerIds[layerId] = true;
                appliedTargetLayerIds[targetLayerId] = true;
            } catch (e) {
                failed++;
                hadLayerErrors = true;
                item.status = "apply_error";
                item.error = String(e);
                log("Failed applying layer " + layerId + ": " + e);
            }
            setProgressTarget(
                progressWindow,
                mapRange(i + 1, 0, layers.length, PROGRESS_APPLY_START, PROGRESS_APPLY_END),
                (shouldApplyFontOnly ? "Updating font: " : "Creating translated layer: ") +
                    (item.layerName || layerId),
                i + 1,
                layers.length,
                null,
                false
            );
        }

        meta.appliedAt = isoNow();
        meta.appliedCount = applied;
        meta.fontOnlyCount = fontOnly;
        meta.skippedCount = skipped;
        meta.applyErrorCount = failed;
        payload.meta = meta;

        try {
            writeJson(jsonFile, payload);
        } catch (writeError) {
            log("Failed writing apply status JSON: " + writeError);
        }

        if (!debug && !dryRun && failed === 0 && !hadLayerErrors) {
            try {
                if (jsonFile.exists && !jsonFile.remove()) {
                    log("Could not remove temp JSON: " + jsonFile.fsName);
                } else {
                    log("Removed temp JSON: " + jsonFile.fsName);
                }
            } catch (removeError) {
                log("Temp JSON removal failed: " + removeError);
            }
        } else {
            log("Kept temp JSON for debug/dry-run/errors: " + jsonFile.fsName);
        }

        if (translatedGroup) {
            moveLayerSetToTop(doc, translatedGroup);
        }

        return {
            applied: applied,
            fontOnly: fontOnly,
            skipped: skipped,
            failed: failed,
            hadLayerErrors: hadLayerErrors,
            translationSummary: meta.translationSummary || null
        };
    }

    function buildSummaryMessage(exportedCount, pythonExitCode, applyResult, jsonFile, totalSeconds) {
        var lines = [];
        lines.push("PSTranslate complete.");
        lines.push("Total time: " + formatDuration(totalSeconds));
        lines.push("Exported text layers: " + exportedCount);
        lines.push("Python exit code: " + pythonExitCode);

        if (applyResult.translationSummary) {
            lines.push("Translated: " + applyResult.translationSummary.translated);
            lines.push("Translation skipped: " + applyResult.translationSummary.skipped);
            lines.push("Translation failed: " + applyResult.translationSummary.failed);
        }

        lines.push("Applied: " + applyResult.applied);
        lines.push("Font-only updated: " + applyResult.fontOnly);
        lines.push("Apply skipped: " + applyResult.skipped);
        lines.push("Apply failed: " + applyResult.failed);

        if (DEBUG || DRY_RUN || applyResult.failed > 0 || applyResult.hadLayerErrors || pythonExitCode !== 0) {
            lines.push("");
            lines.push("Temporary JSON was kept:");
            lines.push(jsonFile.fsName);
            lines.push("");
            lines.push("Logs:");
            lines.push(getLogFile().fsName);
            lines.push(new File(getScriptFolder().fsName + "/logs/ps_text_translate.log").fsName);
        }

        return lines.join("\n");
    }

    // ------------------------------------------------------------------
    // Raster text mode: capture selections, OCR them, rebuild text layers.
    // ------------------------------------------------------------------

    function askTranslationMode() {
        var win = new Window("dialog", "PSTranslate");
        win.orientation = "column";
        win.alignChildren = "fill";
        win.margins = 16;
        win.spacing = 10;

        var label = win.add("statictext", undefined, "What do you want to translate?");
        var group = win.add("panel");
        group.orientation = "column";
        group.alignChildren = "left";
        group.margins = 12;

        var textLayerRadio = group.add("radiobutton", undefined, "Text layers (existing Type layers)");
        var rasterRadio = group.add("radiobutton", undefined, "Rasterized text (select areas of flattened art)");
        textLayerRadio.value = true;

        var note = win.add("statictext", undefined, "", { multiline: true });
        note.preferredSize = [420, 48];
        note.text = "Rasterized text mode sends cropped images of your selected areas " +
            "to a third-party vision API. Do not use it on confidential artwork " +
            "unless your provider allows it.";

        var buttons = win.add("group");
        buttons.alignment = "right";
        var ok = buttons.add("button", undefined, "Continue", { name: "ok" });
        var cancel = buttons.add("button", undefined, "Cancel", { name: "cancel" });
        ok.onClick = function () {
            win.close(1);
        };
        cancel.onClick = function () {
            win.close(0);
        };

        if (win.show() !== 1) {
            return null;
        }
        return rasterRadio.value ? "raster" : "text";
    }

    function boundsValueToPx(value) {
        // Selection bounds come back as UnitValues; tolerate plain numbers too.
        try {
            if (value && typeof value.as === "function") {
                return Number(value.as("px"));
            }
        } catch (e) {
        }
        return Number(value);
    }

    function normalizeBounds(selectionBounds) {
        return [
            boundsValueToPx(selectionBounds[0]),
            boundsValueToPx(selectionBounds[1]),
            boundsValueToPx(selectionBounds[2]),
            boundsValueToPx(selectionBounds[3])
        ];
    }

    function formatRegionId(index) {
        return index < 10 ? "0" + index : String(index);
    }

    function hasActiveSelection(doc) {
        try {
            var bounds = doc.selection.bounds;
            return !!bounds && bounds.length === 4;
        } catch (e) {
            return false;
        }
    }

    function captureSelectionRegion(doc) {
        var bounds;
        try {
            bounds = doc.selection.bounds;
        } catch (e) {
            return null;
        }
        if (!bounds || bounds.length !== 4) {
            return null;
        }

        var normalized = normalizeBounds(bounds);
        if (normalized[2] - normalized[0] < 2 || normalized[3] - normalized[1] < 2) {
            return null;
        }

        // Snap to whole pixels and clamp to the canvas.
        var left = Math.max(0, Math.round(normalized[0]));
        var top = Math.max(0, Math.round(normalized[1]));
        var right = Math.min(Math.round(doc.width.as("px")), Math.round(normalized[2]));
        var bottom = Math.min(Math.round(doc.height.as("px")), Math.round(normalized[3]));
        if (right - left < 2 || bottom - top < 2) {
            return null;
        }

        return {
            left: left,
            top: top,
            width: right - left,
            height: bottom - top
        };
    }

    function splitRegionIntoTiles(region, tileSide) {
        // Split a large region into a grid of roughly equal tiles no larger than tileSide.
        var tiles = [];
        var cols = Math.max(1, Math.ceil(region.width / tileSide));
        var rows = Math.max(1, Math.ceil(region.height / tileSide));
        var tileW = Math.ceil(region.width / cols);
        var tileH = Math.ceil(region.height / rows);
        for (var r = 0; r < rows; r++) {
            for (var c = 0; c < cols; c++) {
                var left = region.left + c * tileW;
                var top = region.top + r * tileH;
                var width = Math.min(tileW, region.left + region.width - left);
                var height = Math.min(tileH, region.top + region.height - top);
                if (width >= 2 && height >= 2) {
                    tiles.push({ left: left, top: top, width: width, height: height });
                }
            }
        }
        return tiles;
    }

    function runRasterSession(doc, runToken) {
        // One-shot flow: use the current selection, or the whole canvas when none exists.
        var region = null;
        if (hasActiveSelection(doc)) {
            region = captureSelectionRegion(doc);
            if (!region) {
                alert("The current selection is too small or outside the canvas.");
                return;
            }
            log("Raster mode using the selection: " + region.left + "," + region.top + " " +
                region.width + "x" + region.height + ".");
        } else {
            region = {
                left: 0,
                top: 0,
                width: Math.round(doc.width.as("px")),
                height: Math.round(doc.height.as("px"))
            };
            log("Raster mode using the whole canvas: " + region.width + "x" + region.height + ".");
        }

        var tiles = splitRegionIntoTiles(region, OCR_TILE_SIDE);
        if (!tiles.length) {
            alert("Nothing to process: the area is too small.");
            return;
        }
        log("Raster mode split the area into " + tiles.length + " tile(s).");

        try {
            startRasterProcessing(doc, region, tiles, runToken);
        } catch (e) {
            log("Raster flow failed: " + e);
            alert("PSTranslate failed:\n" + e + "\n\nLog:\n" + getLogFile().fsName);
        }
    }

    function getRegionImageFile(runToken, regionId) {
        return new File(getDataFolder().fsName + "/ocr_region_" + runToken + "_" + regionId + ".png");
    }

    function captureRegionToPng(doc, region, regionId, runToken, upscaleBelowPx) {
        var target = getRegionImageFile(runToken, regionId);
        var tempDoc = null;

        try {
            var duplicate = doc.duplicate();
            tempDoc = app.activeDocument;
            if (!tempDoc || tempDoc === doc) {
                throw new Error("Could not duplicate the document for cropping.");
            }

            // Crop to the region on the duplicate so the source PSD stays untouched.
            tempDoc.crop([region.left, region.top, region.left + region.width, region.top + region.height]);

            // Upscale small regions so short UI text is still legible to the model.
            var upscale = 1;
            if (upscaleBelowPx > 0) {
                var shortest = Math.min(tempDoc.width.as("px"), tempDoc.height.as("px"));
                if (shortest < upscaleBelowPx) {
                    upscale = Math.min(
                        OCR_MAX_UPSCALE,
                        Math.max(1, Math.ceil(upscaleBelowPx / Math.max(1, shortest)))
                    );
                    if (upscale > 1) {
                        tempDoc.resizeImage(
                            tempDoc.width.as("px") * upscale,
                            tempDoc.height.as("px") * upscale
                        );
                    }
                }
            }

            tempDoc.flatten();

            // Sample the background colour here: the duplicate doc has no user color
            // samplers, so we never touch the source document's sampler state.
            var maskColor = sampleDocumentCorners(tempDoc);

            var pngOptions = new PNGSaveOptions();
            pngOptions.compression = 6;
            tempDoc.saveAs(target, pngOptions, true, Extension.LOWERCASE);
            return {
                file: target,
                width: Math.round(tempDoc.width.as("px")),
                height: Math.round(tempDoc.height.as("px")),
                upscale: upscale,
                maskColor: maskColor
            };
        } finally {
            if (tempDoc) {
                try {
                    tempDoc.close(SaveOptions.DONOTSAVECHANGES);
                } catch (closeError) {
                    log("Could not close OCR temp document: " + closeError);
                }
            }
            // The capture opens a duplicate; make sure the source PSD is active again.
            try {
                app.activeDocument = doc;
            } catch (activateError) {
                log("Could not reactivate the source document: " + activateError);
            }
        }
    }

    function buildOcrManifest(doc, regions, runToken, upscaleBelowPx, progressWindow) {
        var items = [];
        var failed = 0;

        for (var i = 0; i < regions.length; i++) {
            var regionId = formatRegionId(i + 1);
            setProgressTarget(
                progressWindow,
                mapRange(i, 0, regions.length, PROGRESS_EXPORT_START, PROGRESS_EXPORT_END),
                "Cropping text area " + regionId + "...",
                i,
                regions.length,
                null,
                false
            );

            var item = {
                regionId: regionId,
                imagePath: "",
                left: regions[i].left,
                top: regions[i].top,
                width: regions[i].width,
                height: regions[i].height,
                upscale: 1,
                maskColor: "",
                extractedText: "",
                alignment: "",
                bbox: null,
                status: "pending",
                error: ""
            };

            try {
                var capture = captureRegionToPng(doc, regions[i], regionId, runToken, upscaleBelowPx);
                item.imagePath = capture.file.fsName;
                item.upscale = capture.upscale;
                item.maskColor = capture.maskColor ? String(capture.maskColor) : "";
            } catch (e) {
                failed++;
                item.status = "capture_error";
                item.error = String(e);
                log("Could not capture region " + regionId + ": " + e);
            }
            items.push(item);
        }

        // One background colour for the whole selected area, picked from the tiles.
        var colourCounts = {};
        var maskColor = "";
        var maskCount = 0;
        for (var k = 0; k < items.length; k++) {
            var hex = items[k].maskColor;
            if (!hex) {
                continue;
            }
            colourCounts[hex] = (colourCounts[hex] || 0) + 1;
            if (colourCounts[hex] > maskCount) {
                maskCount = colourCounts[hex];
                maskColor = hex;
            }
        }

        return { items: items, failed: failed, maskColor: maskColor };
    }

    function writeOcrManifest(jsonFile, doc, items, region, maskColor) {
        var payload = {
            meta: {
                schemaVersion: 1,
                tool: TOOL_NAME,
                mode: "raster",
                documentName: doc.name,
                documentPath: getDocumentPath(doc),
                documentId: getDocumentId(doc),
                exportedAt: isoNow(),
                tempJson: jsonFile.fsName,
                debug: DEBUG,
                dryRun: DRY_RUN,
                photoshopVersion: app.version,
                region: region,
                maskColor: maskColor || ""
            },
            regions: items
        };
        writeJson(jsonFile, payload);
        log("Wrote OCR manifest with " + items.length + " region(s) to " + jsonFile.fsName);
    }

    function findOrCreateLayerSet(doc, name) {
        for (var i = 0; i < doc.layerSets.length; i++) {
            if (doc.layerSets[i].name === name) {
                return doc.layerSets[i];
            }
        }
        var group = doc.layerSets.add();
        group.name = name;
        return group;
    }

    function moveLayerSetToTop(doc, group) {
        try {
            if (doc.layers.length > 0 && doc.layers[0] !== group) {
                group.move(doc.layers[0], ElementPlacement.PLACEBEFORE);
            }
        } catch (e) {
            log("Could not move group " + group.name + " to the top: " + e);
        }
    }

    function sampleDocumentCorners(tempDoc) {
        // Photoshop allows only four color samplers per document and users may
        // already have their own. The temp duplicate starts empty, so fill it.
        var samples = [];
        var samplers = [];
        var width = Math.max(1, Math.round(tempDoc.width.as("px")));
        var height = Math.max(1, Math.round(tempDoc.height.as("px")));
        var inset = 2;
        var points = [
            [inset, inset],
            [Math.max(0, width - inset - 1), inset],
            [inset, Math.max(0, height - inset - 1)],
            [Math.max(0, width - inset - 1), Math.max(0, height - inset - 1)]
        ];

        try {
            for (var i = 0; i < points.length && tempDoc.colorSamplers.length < 4; i++) {
                try {
                    var sampler = tempDoc.colorSamplers.add(points[i]);
                    samplers.push(sampler);
                    samples.push(String(sampler.color.rgb.hexValue));
                } catch (pointError) {
                    log("Could not sample colour point " + i + ": " + pointError);
                }
            }
        } catch (e) {
            log("Could not sample region colour: " + e);
        } finally {
            for (var j = samplers.length - 1; j >= 0; j--) {
                try {
                    samplers[j].remove();
                } catch (removeError) {
                }
            }
        }

        if (!samples.length) {
            return null;
        }

        var counts = {};
        var best = null;
        var bestCount = 0;
        for (var k = 0; k < samples.length; k++) {
            counts[samples[k]] = (counts[samples[k]] || 0) + 1;
            if (counts[samples[k]] > bestCount) {
                bestCount = counts[samples[k]];
                best = samples[k];
            }
        }
        return best;
    }

    function hexToRgb(hex) {
        var value = String(hex).replace(/^#/, "");
        if (value.length !== 6) {
            return null;
        }
        return {
            r: parseInt(value.substr(0, 2), 16),
            g: parseInt(value.substr(2, 2), 16),
            b: parseInt(value.substr(4, 2), 16)
        };
    }

    function createSolidFillLayer(targetSet, name, region, hexColor) {
        var rgb = hexToRgb(hexColor);
        if (!rgb) {
            return null;
        }

        try {
            var fillLayer = targetSet.artLayers.add();
            fillLayer.name = name;
            var color = new SolidColor();
            color.rgb.red = rgb.r;
            color.rgb.green = rgb.g;
            color.rgb.blue = rgb.b;

            // fill() paints inside the active selection, so restrict it to the region.
            var doc = app.activeDocument;
            doc.selection.select([
                [region.left, region.top],
                [region.left + region.width, region.top],
                [region.left + region.width, region.top + region.height],
                [region.left, region.top + region.height]
            ]);
            doc.activeLayer = fillLayer;
            fillLayer.fill(color);
            doc.selection.deselect();
            return fillLayer;
        } catch (e) {
            log("Could not create fill layer " + name + ": " + e);
            return null;
        }
    }

    function estimateFontSizeForHeight(text, targetHeight) {
        // Start from a sane guess; the caller iterates using real layer bounds.
        var lines = String(text).split(/\r\n|\r|\n/).length;
        var perLine = targetHeight / Math.max(1, lines);
        return Math.max(1, perLine * 0.85);
    }

    function createTextLayerForRegion(targetSet, item, block, layerName, yaHeiFontName) {
        var textLayer = targetSet.artLayers.add();
        textLayer.kind = LayerKind.TEXT;
        textLayer.name = layerName;

        var textItem = textLayer.textItem;
        var alignment = block.alignment || "left";
        var justifications = {
            left: Justification.LEFT,
            center: Justification.CENTER,
            right: Justification.RIGHT
        };

        var bbox = block.bbox;
        var blockTop = bbox ? item.top + item.height * bbox[1] : item.top;
        var blockBottom = bbox ? item.top + item.height * bbox[3] : item.top + item.height;
        var targetHeight = Math.max(1, blockBottom - blockTop);
        var boxWidth = bbox
            ? Math.max(1, item.width * (bbox[2] - bbox[0]))
            : item.width;

        // Photoshop uses CR as the paragraph separator; LF would collapse.
        var paragraphText = String(block.text).replace(/\r?\n/g, "\r");

        // Use paragraph text so the layer keeps a fixed box instead of auto-sizing.
        // Set the type first, then contents, then the box: some Photoshop versions
        // reset width/height if they are assigned before the contents.
        textItem.kind = TextType.PARAGRAPHTEXT;
        textItem.contents = paragraphText;
        textItem.width = new UnitValue(boxWidth, "px");
        // Leave headroom: translated text may wrap onto more lines than the source.
        textItem.height = new UnitValue(targetHeight * 2, "px");
        textItem.justification = justifications[alignment] || Justification.LEFT;
        textItem.size = new UnitValue(
            estimateFontSizeForHeight(paragraphText, targetHeight),
            "pt"
        );
        // Match the source line spacing: the block height divided by its line count.
        var lineCount = paragraphText.split(/\r\n|\r|\n/).length;
        if (lineCount > 1) {
            textItem.leading = new UnitValue(targetHeight / lineCount, "px");
        }
        if (yaHeiFontName) {
            textItem.font = yaHeiFontName;
        }

        // Text colour: prefer the model's estimate, else contrast against the sampled background.
        var textHex = block.color ? String(block.color) : "";
        if (!textHex) {
            var bg = hexToRgb(item.maskColor || "");
            if (bg) {
                var luminance = 0.299 * bg.r + 0.587 * bg.g + 0.114 * bg.b;
                textHex = luminance < 128 ? "FFFFFF" : "000000";
            }
        }
        var textRgb = textHex ? hexToRgb(textHex) : null;
        if (textRgb) {
            var textColor = new SolidColor();
            textColor.rgb.red = textRgb.r;
            textColor.rgb.green = textRgb.g;
            textColor.rgb.blue = textRgb.b;
            textItem.color = textColor;
        }

        // Align the rendered block with the region instead of guessing the anchor.
        var bounds = textLayer.bounds;
        var offsetY = blockTop - bounds[1].as("px");
        var offsetX;
        if (alignment === "center" && bbox) {
            var blockCenter = item.left + item.width * ((bbox[0] + bbox[2]) / 2);
            offsetX = blockCenter - (bounds[0].as("px") + bounds[2].as("px")) / 2;
        } else if (alignment === "right" && bbox) {
            offsetX = (item.left + item.width * bbox[2]) - bounds[2].as("px");
        } else {
            offsetX = (bbox ? item.left + item.width * bbox[0] : item.left) - bounds[0].as("px");
        }
        textLayer.translate(new UnitValue(offsetX, "px"), new UnitValue(offsetY, "px"));

        return textLayer;
    }

    function applyOcrResultLayers(doc, jsonFile, progressWindow, runToken) {
        var payload = readJson(jsonFile);
        var meta = payload.meta || {};
        assertDocumentMatches(meta, doc);

        var regions = payload.regions || [];
        var maskMode = meta.ocrMaskMode || "solid";
        var yaHeiFontName = findMicrosoftYaHeiFont();

        if (!yaHeiFontName && !DRY_RUN) {
            alert("Microsoft YaHei was not found in Photoshop fonts.\n" +
                "Text layers will be created, but the font will not be forced.");
            log("Microsoft YaHei font was not found for raster text mode.");
        }

        var group = null;
        var translatedGroup = null;
        var created = 0;
        var failed = 0;
        var skipped = 0;

        // One background layer for the whole selected area, below every text layer.
        // It belongs to the translated group so hiding the original group keeps the mask.
        var backgroundLayer = null;
        if (maskMode === "solid" && meta.region && meta.maskColor && !DRY_RUN) {
            var previousDialogs = app.displayDialogs;
            try {
                app.displayDialogs = DialogModes.NO;
                translatedGroup = findOrCreateLayerSet(doc, OCR_TRANSLATED_GROUP_NAME);
                backgroundLayer = createSolidFillLayer(
                    translatedGroup,
                    OCR_LAYER_PREFIX + "BG",
                    meta.region,
                    String(meta.maskColor)
                );
                log("Created background layer for the selected area.");
            } catch (backgroundError) {
                log("Could not create the background layer: " + backgroundError);
            } finally {
                app.displayDialogs = previousDialogs;
            }
        }

        for (var i = 0; i < regions.length; i++) {
            var item = regions[i];
            setProgressTarget(
                progressWindow,
                mapRange(i, 0, regions.length, PROGRESS_APPLY_START, PROGRESS_APPLY_END),
                "Rebuilding text area " + (item.regionId || (i + 1)) + "...",
                i,
                regions.length,
                null,
                false
            );

            if (item.status !== "extracted" || !item.extractedText) {
                skipped++;
                if (item.status === "error" || item.status === "capture_error") {
                    item.status = "apply_error";
                    item.error = item.error || "Text recognition did not produce text.";
                    failed++;
                }
                continue;
            }

            if (DRY_RUN) {
                item.status = "dry-run";
                skipped++;
                continue;
            }

            var previousDialogs = app.displayDialogs;
            try {
                app.displayDialogs = DialogModes.NO;
                var blocks = (item.blocks && item.blocks.length) ? item.blocks : [{
                    text: item.extractedText,
                    alignment: item.alignment,
                    bbox: item.bbox
                }];
                if (!group) {
                    group = findOrCreateLayerSet(doc, OCR_ORIGINAL_GROUP_NAME);
                }
                for (var b = 0; b < blocks.length; b++) {
                    var layerName = OCR_LAYER_PREFIX + item.regionId + "_" + formatRegionId(b + 1);
                    createTextLayerForRegion(group, item, blocks[b], layerName, yaHeiFontName);
                    created++;
                }
                item.status = "applied";
                item.error = "";
                log("Created " + blocks.length + " text layer(s) for region " + item.regionId + ".");
            } catch (e) {
                item.status = "apply_error";
                item.error = String(e);
                failed++;
                log("Failed creating text layer for region " + item.regionId + ": " + e);
            } finally {
                app.displayDialogs = previousDialogs;
            }
        }

        payload.meta = meta;
        try {
            writeJson(jsonFile, payload);
        } catch (writeError) {
            log("Could not write OCR apply status: " + writeError);
        }

        if (group) {
            moveLayerSetToTop(doc, group);
        }
        if (translatedGroup) {
            moveLayerSetToTop(doc, translatedGroup);
        }

        var keep = DEBUG || DRY_RUN || failed > 0;
        if (!keep) {
            removeTempFile(jsonFile, "OCR manifest");
            for (var j = 0; j < regions.length; j++) {
                if (regions[j].imagePath) {
                    removeTempFile(new File(regions[j].imagePath), "OCR region image");
                }
            }
        } else {
            log("Kept OCR manifest and region images for debug/dry-run/errors: " + jsonFile.fsName);
        }

        return {
            created: created,
            skipped: skipped,
            failed: failed,
            group: group,
            manifest: jsonFile
        };
    }

    function buildRasterSummaryMessage(manifestResult, pythonExitCode, applyResult, translateCounts, totalSeconds) {
        var lines = [];
        lines.push("PSTranslate (raster text) complete.");
        lines.push("Total time: " + formatDuration(totalSeconds));
        lines.push("Areas selected: " + manifestResult.items.length);
        lines.push("Areas cropped: " + (manifestResult.items.length - manifestResult.failed));
        lines.push("Python exit code: " + pythonExitCode);

        if (translateCounts) {
            lines.push("Translated: " + translateCounts.translated);
            lines.push("Translation skipped: " + translateCounts.skipped);
            lines.push("Translation failed: " + translateCounts.failed);
        }

        lines.push("Text layers created: " + applyResult.created);
        lines.push("Areas skipped: " + applyResult.skipped);
        lines.push("Areas failed: " + applyResult.failed);
        lines.push("");
        lines.push("The original pixels were left untouched; recognized originals are in \"" +
            OCR_ORIGINAL_GROUP_NAME + "\" and translations in \"" +
            OCR_TRANSLATED_GROUP_NAME + "\".");
        return lines.join("\n");
    }

    function startRasterProcessing(doc, region, regions, runToken) {
        var startedAt = new Date().getTime();
        var progressWindow = null;
        var ocrConfig = readOcrSettings();
        var originalRulerUnits = app.preferences.rulerUnits;
        try {
            if (!doc) {
                throw new Error("The source document is no longer open.");
            }
            app.preferences.rulerUnits = Units.PIXELS;

            if (!regions || !regions.length) {
                throw new Error("No text areas were selected.");
            }

            progressWindow = createProgressWindow(regions.length);
            setProgressTarget(progressWindow, 0, "Preparing " + regions.length + " text area(s)...", 0, regions.length, null, true);

            var jsonFile = getOcrManifestFile(runToken);
            var manifest = buildOcrManifest(
                doc,
                regions,
                runToken,
                ocrConfig.upscaleBelowPx,
                progressWindow
            );
            writeOcrManifest(jsonFile, doc, manifest.items, region, manifest.maskColor);

            if (!manifest.items.length) {
                closeProgressWindow(progressWindow);
                progressWindow = null;
                alert("No text areas were captured.");
                return null;
            }

            var ocrExit = runPythonTranslation(jsonFile, progressWindow, runToken, true);
            if (ocrExit === 9009) {
                throw new Error("Python 3 was not found. Install Python 3.8 or newer and try again.");
            }
            if (ocrExit !== 0 && ocrExit !== 3) {
                throw new Error("Text recognition failed. Exit code: " + ocrExit);
            }

            var applyResult = applyOcrResultLayers(doc, jsonFile, progressWindow, runToken);
            if (applyResult.created === 0) {
                closeProgressWindow(progressWindow);
                progressWindow = null;
                alert("No text layers were created. Nothing to translate.");
                return null;
            }

            // Reuse the existing export -> translate -> apply pipeline on the new layers.
            var totalTextLayers = countTextLayers(doc);
            var translateJson = getRunFile("ps_text_layers", ".json", runToken);
            var exportedCount = exportDocumentText(doc, translateJson, progressWindow, totalTextLayers);
            var translateExit = runPythonTranslation(translateJson, progressWindow, runToken);

            if (translateExit !== 0 && translateExit !== 3) {
                throw new Error("Python translation failed. Exit code: " + translateExit);
            }

            var translateApply = applyTranslatedText(doc, translateJson, progressWindow, OCR_TRANSLATED_GROUP_NAME);
            var totalSeconds = elapsedSecondsSince(startedAt);

            closeProgressWindow(progressWindow);
            progressWindow = null;
            alert(buildRasterSummaryMessage(
                manifest,
                ocrExit,
                applyResult,
                translateApply.translationSummary,
                totalSeconds
            ));
            return true;
        } finally {
            closeProgressWindow(progressWindow);
            app.preferences.rulerUnits = originalRulerUnits;
        }
    }

    function readOcrSettings() {
        // Defaults mirror ps_text_translate.py; the Python side validates for real.
        var settings = { upscaleBelowPx: 64, maskMode: "solid" };
        try {
            var configFile = new File(getScriptFolder().fsName + "/" + CONFIG_FILE_NAME);
            if (configFile.exists) {
                var config = readJson(configFile);
                if (config && config.ocr) {
                    if (typeof config.ocr.upscale_below_px !== "undefined") {
                        settings.upscaleBelowPx = Number(config.ocr.upscale_below_px);
                    }
                    if (config.ocr.mask_mode) {
                        settings.maskMode = String(config.ocr.mask_mode);
                    }
                }
            }
        } catch (e) {
            log("Could not read OCR settings from config.json: " + e);
        }
        return settings;
    }

    function main() {
        if (!app.documents.length) {
            alert("No Photoshop document is open.");
            return;
        }

        var mode = askTranslationMode();
        if (mode === null) {
            return;
        }

        var doc = app.activeDocument;
        var originalRulerUnits = app.preferences.rulerUnits;
        var originalActiveLayer = doc.activeLayer;
        var runToken = createRunToken();
        var jsonFile = getDefaultJsonFile(runToken);
        var startedAt = new Date().getTime();
        var progressWindow = null;

        if (mode === "raster") {
            if (!hasActiveSelection(doc)) {
                log("Raster mode started without an active selection; opening the panel.");
                alert("No selection found.\n\n" +
                    "Drag a rectangular marquee around one block of text, " +
                    "then click \"Add area\" in the next window. " +
                    "Repeat for every block you want to translate.");
            }
            try {
                runRasterSession(doc, runToken);
            } catch (e) {
                log("Could not open the raster selection panel: " + e);
                alert("PSTranslate failed:\n" + e +
                    "\n\nLog:\n" + getLogFile().fsName);
            }
            return;
        }

        try {
            app.preferences.rulerUnits = Units.PIXELS;

            progressWindow = createProgressWindow(0);
            setProgressTarget(progressWindow, 0, "Scanning active document...", 0, 0, null, true);
            var totalTextLayers = countTextLayers(doc);
            setProgressTarget(
                progressWindow,
                PROGRESS_SCAN_END,
                "Found " + totalTextLayers + " text layer(s).",
                0,
                totalTextLayers,
                null,
                true
            );

            var exportedCount = exportDocumentText(doc, jsonFile, progressWindow, totalTextLayers);
            if (exportedCount === 0) {
                closeProgressWindow(progressWindow);
                progressWindow = null;
                removeTempFile(jsonFile, "empty translation JSON");
                alert("No text layers were found in the active document.");
                return;
            }

            var pythonExitCode = runPythonTranslation(jsonFile, progressWindow, runToken);
            if (!jsonFile.exists) {
                throw new Error("Translation JSON disappeared after Python run: " + jsonFile.fsName);
            }
            if (pythonExitCode === 9009) {
                throw new Error("Python 3 was not found. Install Python 3.8 or newer and try again.");
            }
            if (pythonExitCode !== 0 && pythonExitCode !== 3) {
                throw new Error("Python translation failed before usable layer results were produced. Exit code: " + pythonExitCode);
            }

            var applyResult = applyTranslatedText(doc, jsonFile, progressWindow);
            var totalSeconds = elapsedSecondsSince(startedAt);
            setProgressTarget(
                progressWindow,
                PROGRESS_APPLY_END,
                "PSTranslate complete.",
                exportedCount,
                exportedCount,
                0,
                true
            );
            $.sleep(300);
            closeProgressWindow(progressWindow);
            progressWindow = null;
            log("One-click finished. Exported=" + exportedCount +
                ", pythonExitCode=" + pythonExitCode +
                ", applied=" + applyResult.applied +
                ", fontOnly=" + applyResult.fontOnly +
                ", skipped=" + applyResult.skipped +
                ", failed=" + applyResult.failed +
                ", elapsed=" + formatDuration(totalSeconds));
            alert(buildSummaryMessage(exportedCount, pythonExitCode, applyResult, jsonFile, totalSeconds));
        } catch (e) {
            var failureSeconds = elapsedSecondsSince(startedAt);
            if (progressWindow) {
                setProgressTarget(progressWindow, progressWindow.displayPercent, "PSTranslate failed.", 0, 0, 0, true);
                $.sleep(150);
                closeProgressWindow(progressWindow);
                progressWindow = null;
            }
            log("One-click failed after " + formatDuration(failureSeconds) + ": " + e);
            alert("PSTranslate failed:\n" + e +
                "\n\nElapsed: " + formatDuration(failureSeconds) +
                "\n\nTemporary JSON, if created:\n" + jsonFile.fsName +
                "\n\nLog:\n" + getLogFile().fsName);
        } finally {
            closeProgressWindow(progressWindow);
            try {
                doc.activeLayer = originalActiveLayer;
            } catch (ignored) {
            }
            app.preferences.rulerUnits = originalRulerUnits;
        }
    }

    main();
}());

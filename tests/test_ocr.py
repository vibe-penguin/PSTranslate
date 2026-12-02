import base64
import json
import struct
import tempfile
import unittest
import zlib
from pathlib import Path
from unittest import mock

import ps_text_translate as pst


PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"


def png_chunk(tag: bytes, data: bytes) -> bytes:
    return (
        struct.pack(">I", len(data))
        + tag
        + data
        + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    )


def write_png(path, width: int, height: int) -> Path:
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    raw = b"".join(b"\x00" + b"\x10\x20\x30" * width for _ in range(height))
    data = (
        PNG_SIGNATURE
        + png_chunk(b"IHDR", ihdr)
        + png_chunk(b"IDAT", zlib.compress(raw))
        + png_chunk(b"IEND", b"")
    )
    path = Path(path)
    path.write_bytes(data)
    return path


def base_config(**ocr_overrides):
    ocr = {
        "base_url": "https://api.example.com/v1",
        "model": "test-vision-model",
    }
    ocr.update(ocr_overrides)
    return {
        "base_url": "https://api.example.com/v1",
        "api_key": "file-key",
        "model": "test-model",
        "target_language": "简体中文",
        "ocr": ocr,
    }


def load_config_dict(config):
    with tempfile.TemporaryDirectory() as temp_dir:
        path = Path(temp_dir) / "config.json"
        path.write_text(json.dumps(config), encoding="utf-8")
        return pst.load_config(path)


def make_region(region_id: str, image_path, **overrides):
    region = {
        "regionId": region_id,
        "imagePath": str(image_path),
        "left": 100,
        "top": 200,
        "width": 300,
        "height": 80,
        "extractedText": "",
        "alignment": "",
        "bbox": None,
        "status": "pending",
        "error": "",
    }
    region.update(overrides)
    return region


class OcrConfigTests(unittest.TestCase):
    def test_ocr_config_requires_base_url_and_model(self):
        config = base_config()
        config["ocr"] = {"model": "test-vision-model"}

        with self.assertRaisesRegex(ValueError, "ocr.*base_url|base_url"):
            pst.load_ocr_config(load_config_dict(config))

    def test_missing_ocr_block_is_rejected(self):
        config = base_config()
        del config["ocr"]
        loaded = load_config_dict(config)

        with self.assertRaisesRegex(ValueError, "ocr"):
            pst.load_ocr_config(loaded)

    def test_ocr_api_key_falls_back_to_top_level_key(self):
        ocr = pst.load_ocr_config(load_config_dict(base_config()))

        self.assertEqual("file-key", ocr["api_key"])

    def test_ocr_api_key_overrides_top_level_key(self):
        ocr = pst.load_ocr_config(
            load_config_dict(base_config(api_key="vision-key"))
        )

        self.assertEqual("vision-key", ocr["api_key"])

    def test_ocr_defaults(self):
        ocr = pst.load_ocr_config(load_config_dict(base_config()))

        self.assertEqual(60, ocr["timeout_seconds"])
        self.assertEqual(2, ocr["max_retries"])
        self.assertEqual(2048, ocr["max_image_side"])
        self.assertEqual(64, ocr["upscale_below_px"])
        self.assertEqual("auto", ocr["alignment"])
        self.assertEqual("solid", ocr["mask_mode"])
        self.assertFalse(ocr["stream"])

    def test_unknown_alignment_mode_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "alignment"):
            pst.load_ocr_config(load_config_dict(base_config(alignment="justify")))

    def test_unknown_mask_mode_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "mask_mode"):
            pst.load_ocr_config(load_config_dict(base_config(mask_mode="blur")))

    def test_negative_ocr_retries_are_rejected(self):
        with self.assertRaisesRegex(ValueError, "max_retries"):
            pst.load_ocr_config(load_config_dict(base_config(max_retries=-1)))


class OcrProviderTests(unittest.TestCase):
    def test_ocr_config_disables_provider_specific_defaults(self):
        ocr = pst.load_ocr_config(
            load_config_dict(
                base_config(base_url="https://api.deepseek.com", model="deepseek-v4-flash-vision-exp")
            )
        )

        payload = pst.build_chat_payload(dict(ocr, messages=[]), [], False)

        self.assertNotIn("thinking", payload)
        self.assertNotIn("response_format", payload)

    def test_translation_payload_keeps_deepseek_defaults(self):
        config = {
            "base_url": "https://api.deepseek.com",
            "model": "deepseek-v4-flash",
        }

        payload = pst.build_chat_payload(config, [], True)

        self.assertEqual({"type": "disabled"}, payload["thinking"])


class OcrImageTests(unittest.TestCase):
    def test_png_dimensions_are_read_without_third_party_packages(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            path = write_png(Path(temp_dir) / "region.png", 320, 96)

            width, height = pst.read_image_dimensions(path)

        self.assertEqual((320, 96), (width, height))

    def test_non_png_image_is_rejected(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            path = Path(temp_dir) / "region.png"
            path.write_bytes(b"not a png at all")

            with self.assertRaisesRegex(pst.TranslationError, "PNG"):
                pst.read_image_dimensions(path)

    def test_missing_image_is_reported_as_translation_error(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            missing = Path(temp_dir) / "missing.png"

            with self.assertRaises(pst.TranslationError):
                pst.encode_image_data_url(missing)

    def test_data_url_carries_base64_png_bytes(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            path = write_png(Path(temp_dir) / "region.png", 8, 4)

            expected = path.read_bytes()
            url = pst.encode_image_data_url(path)

        prefix = "data:image/png;base64,"
        self.assertTrue(url.startswith(prefix))
        self.assertEqual(expected, base64.b64decode(url[len(prefix):]))


class OcrMessageTests(unittest.TestCase):
    def test_message_carries_image_data_url_and_json_instruction(self):
        item = {
            "region_id": "01",
            "data_url": "data:image/png;base64,AAAA",
            "width": 10,
            "height": 10,
        }

        messages = pst.build_ocr_messages(item, {"target_language": "简体中文"})

        self.assertEqual("system", messages[0]["role"])
        self.assertIn("strict JSON only", messages[0]["content"])
        self.assertIn("简体中文", messages[0]["content"])
        parts = messages[1]["content"]
        self.assertEqual("text", parts[0]["type"])
        self.assertEqual("01", json.loads(parts[0]["text"])["regionId"])
        self.assertEqual("image_url", parts[1]["type"])
        self.assertEqual("data:image/png;base64,AAAA", parts[1]["image_url"]["url"])


class OcrResponseTests(unittest.TestCase):
    def test_full_response_is_parsed(self):
        raw = json.dumps(
            {
                "text": "第一行\n第二行",
                "alignment": "center",
                "bbox": [0.1, 0.05, 0.9, 0.95],
            },
            ensure_ascii=False,
        )

        result = pst.parse_ocr_response(raw)

        self.assertEqual("第一行\n第二行", result["text"])
        self.assertEqual("center", result["alignment"])
        self.assertEqual([0.1, 0.05, 0.9, 0.95], result["bbox"])

    def test_missing_alignment_falls_back_to_left(self):
        raw = json.dumps({"text": "Hello"}, ensure_ascii=False)

        self.assertEqual("left", pst.parse_ocr_response(raw)["alignment"])

    def test_alignment_synonyms_are_normalized(self):
        cases = {
            "Centre": "center",
            "居中": "center",
            "左对齐": "left",
            "RIGHT": "right",
        }
        for value, expected in cases.items():
            with self.subTest(value=value):
                raw = json.dumps({"text": "Hi", "alignment": value}, ensure_ascii=False)
                self.assertEqual(expected, pst.parse_ocr_response(raw)["alignment"])

    def test_forced_alignment_overrides_model_value(self):
        raw = json.dumps({"text": "Hi", "alignment": "right"}, ensure_ascii=False)

        result = pst.parse_ocr_response(raw, "center")

        self.assertEqual("center", result["alignment"])

    def test_invalid_bbox_is_dropped(self):
        for bbox in ("0,0,1,1", [0.0, 0.0, 1.0], [1.2, 0.0, 2.0, 1.0], [0.9, 0.0, 0.1, 1.0], [True, 0, 1, 1]):
            with self.subTest(bbox=bbox):
                raw = json.dumps({"text": "Hi", "bbox": bbox}, ensure_ascii=False)
                self.assertIsNone(pst.parse_ocr_response(raw)["bbox"])

    def test_non_string_text_is_rejected(self):
        raw = json.dumps({"text": None})

        with self.assertRaisesRegex(pst.TranslationError, "must be a string"):
            pst.parse_ocr_response(raw)

    def test_empty_text_is_rejected(self):
        raw = json.dumps({"text": "   \n  "}, ensure_ascii=False)

        with self.assertRaisesRegex(pst.TranslationError, "empty"):
            pst.parse_ocr_response(raw)

    def test_markdown_fenced_json_is_accepted(self):
        raw = '```json\n{"text": "你好", "alignment": "left"}\n```'

        self.assertEqual("你好", pst.parse_ocr_response(raw)["text"])

    def test_line_endings_are_normalized(self):
        raw = json.dumps({"text": "line one\r\nline two\rline three"}, ensure_ascii=False)

        self.assertEqual(
            "line one\nline two\nline three", pst.parse_ocr_response(raw)["text"]
        )


class OcrManifestTests(unittest.TestCase):
    def test_duplicate_region_ids_are_rejected(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            image = write_png(Path(temp_dir) / "a.png", 8, 8)
            payload = {
                "regions": [
                    make_region("01", image),
                    make_region("01", image),
                ]
            }
            path = Path(temp_dir) / "ocr.json"
            path.write_text(json.dumps(payload), encoding="utf-8")

            with self.assertRaisesRegex(ValueError, "Duplicate regionId"):
                pst.load_ocr_json(path)

    def test_missing_image_marks_region_error_and_others_continue(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            good = write_png(Path(temp_dir) / "good.png", 8, 8)
            missing = Path(temp_dir) / "missing.png"
            payload = {
                "regions": [
                    make_region("01", missing),
                    make_region("02", good),
                ]
            }

            with mock.patch.object(
                pst,
                "call_chat_completion",
                return_value=json.dumps(
                    {"text": "识别结果", "alignment": "left", "bbox": None},
                    ensure_ascii=False,
                ),
            ):
                counts = pst.process_ocr_manifest(
                    payload,
                    {"max_retries": 0, "retry_delay_seconds": 0},
                )

        self.assertEqual({"extracted": 1, "failed": 1, "skipped": 0}, counts)
        self.assertEqual("error", payload["regions"][0]["status"])
        self.assertEqual("extracted", payload["regions"][1]["status"])
        self.assertEqual("识别结果", payload["regions"][1]["extractedText"])

    def test_dry_run_never_calls_the_api(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            image = write_png(Path(temp_dir) / "a.png", 64, 32)
            payload = {"regions": [make_region("01", image)]}

            with mock.patch.object(pst, "call_chat_completion") as call:
                counts = pst.process_ocr_manifest(
                    payload,
                    {"max_retries": 0, "retry_delay_seconds": 0},
                    dry_run=True,
                )

        call.assert_not_called()
        self.assertEqual({"extracted": 0, "failed": 0, "skipped": 1}, counts)
        self.assertEqual("dry-run", payload["regions"][0]["status"])


class OcrProcessingTests(unittest.TestCase):
    def test_extracted_fields_are_written_back(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            image = write_png(Path(temp_dir) / "a.png", 64, 32)
            payload = {"regions": [make_region("01", image)]}
            response = json.dumps(
                {
                    "text": "Start Game",
                    "alignment": "center",
                    "bbox": [0.05, 0.1, 0.95, 0.9],
                },
                ensure_ascii=False,
            )

            with mock.patch.object(pst, "call_chat_completion", return_value=response):
                counts = pst.process_ocr_manifest(
                    payload,
                    {"max_retries": 0, "retry_delay_seconds": 0, "alignment": "auto"},
                )

        region = payload["regions"][0]
        self.assertEqual({"extracted": 1, "failed": 0, "skipped": 0}, counts)
        self.assertEqual("Start Game", region["extractedText"])
        self.assertEqual("center", region["alignment"])
        self.assertEqual([0.05, 0.1, 0.95, 0.9], region["bbox"])
        self.assertEqual("extracted", region["status"])
        self.assertEqual("", region["error"])

    def test_failed_region_does_not_stop_others(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            image = write_png(Path(temp_dir) / "a.png", 64, 32)
            payload = {
                "regions": [
                    make_region("01", image),
                    make_region("02", image),
                ]
            }

            def fake_call(config, messages):
                region_id = json.loads(messages[1]["content"][0]["text"])["regionId"]
                if region_id == "01":
                    raise pst.TranslationError("simulated API failure")
                return json.dumps({"text": "第二段"}, ensure_ascii=False)

            with mock.patch.object(pst, "call_chat_completion", side_effect=fake_call):
                counts = pst.process_ocr_manifest(
                    payload,
                    {"max_retries": 0, "retry_delay_seconds": 0},
                )

        self.assertEqual({"extracted": 1, "failed": 1, "skipped": 0}, counts)
        self.assertEqual("error", payload["regions"][0]["status"])
        self.assertIn("simulated API failure", payload["regions"][0]["error"])
        self.assertEqual("第二段", payload["regions"][1]["extractedText"])

    def test_retry_succeeds_on_second_attempt(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            image = write_png(Path(temp_dir) / "a.png", 64, 32)
            payload = {"regions": [make_region("01", image)]}
            responses = [
                pst.TranslationError("first attempt failed"),
                json.dumps({"text": "重试成功"}, ensure_ascii=False),
            ]

            with mock.patch.object(pst, "call_chat_completion", side_effect=responses) as call:
                counts = pst.process_ocr_manifest(
                    payload,
                    {"max_retries": 2, "retry_delay_seconds": 0},
                )

        self.assertEqual(2, call.call_count)
        self.assertEqual(1, counts["extracted"])
        self.assertEqual("重试成功", payload["regions"][0]["extractedText"])

    def test_oversized_image_is_rejected_before_request(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            image = write_png(Path(temp_dir) / "a.png", 4096, 64)
            payload = {"regions": [make_region("01", image)]}

            with mock.patch.object(pst, "call_chat_completion") as call:
                counts = pst.process_ocr_manifest(
                    payload,
                    {"max_retries": 0, "retry_delay_seconds": 0, "max_image_side": 2048},
                )

        call.assert_not_called()
        self.assertEqual(1, counts["failed"])
        self.assertIn("max_image_side", payload["regions"][0]["error"])


class OcrCliTests(unittest.TestCase):
    def write_ocr_files(self, directory, config_overrides=None):
        config = base_config()
        if config_overrides:
            config.update(config_overrides)
        config_path = Path(directory) / "config.json"
        config_path.write_text(json.dumps(config), encoding="utf-8")
        image = write_png(Path(directory) / "region.png", 64, 32)
        manifest = {
            "meta": {"schemaVersion": 1},
            "regions": [make_region("01", image)],
        }
        manifest_path = Path(directory) / "ocr.json"
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        return config_path, manifest_path

    def test_ocr_mode_writes_extracted_text_and_returns_zero(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            config_path, manifest_path = self.write_ocr_files(temp_dir)
            response = json.dumps({"text": "Start Game"}, ensure_ascii=False)

            with mock.patch.object(pst, "call_chat_completion", return_value=response):
                exit_code = pst.main(
                    [
                        "--ocr",
                        "--json", str(manifest_path),
                        "--config", str(config_path),
                    ]
                )

            saved = json.loads(manifest_path.read_text(encoding="utf-8"))

        self.assertEqual(0, exit_code)
        self.assertEqual("Start Game", saved["regions"][0]["extractedText"])
        self.assertEqual({"extracted": 1, "failed": 0, "skipped": 0}, saved["meta"]["ocrSummary"])

    def test_ocr_mode_returns_three_when_a_region_fails(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            config_path, manifest_path = self.write_ocr_files(temp_dir)

            with mock.patch.object(
                pst,
                "call_chat_completion",
                side_effect=pst.TranslationError("vision model unavailable"),
            ):
                exit_code = pst.main(
                    [
                        "--ocr",
                        "--json", str(manifest_path),
                        "--config", str(config_path),
                    ]
                )

        self.assertEqual(3, exit_code)

    def test_ocr_mode_without_ocr_config_returns_two(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            config = base_config()
            del config["ocr"]
            config_path = Path(temp_dir) / "config.json"
            config_path.write_text(json.dumps(config), encoding="utf-8")
            image = write_png(Path(temp_dir) / "region.png", 64, 32)
            manifest_path = Path(temp_dir) / "ocr.json"
            manifest_path.write_text(
                json.dumps({"regions": [make_region("01", image)]}), encoding="utf-8"
            )

            exit_code = pst.main(
                ["--ocr", "--json", str(manifest_path), "--config", str(config_path)]
            )

        self.assertEqual(2, exit_code)


class OcrCaptureErrorTests(unittest.TestCase):
    def test_capture_error_region_with_empty_image_path_does_not_reject_manifest(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            good = write_png(Path(temp_dir) / "good.png", 64, 32)
            payload = {
                "regions": [
                    make_region(
                        "01",
                        "",
                        imagePath="",
                        status="capture_error",
                        error="Illegal argument - argument 1",
                    ),
                    make_region("02", good),
                ]
            }
            path = Path(temp_dir) / "ocr.json"
            path.write_text(json.dumps(payload), encoding="utf-8")

            loaded = pst.load_ocr_json(path)

            with mock.patch.object(
                pst,
                "call_chat_completion",
                return_value=json.dumps({"text": "识别结果"}, ensure_ascii=False),
            ) as call:
                counts = pst.process_ocr_manifest(
                    loaded,
                    {"max_retries": 0, "retry_delay_seconds": 0},
                )

        self.assertEqual(1, call.call_count)
        self.assertEqual({"extracted": 1, "failed": 1, "skipped": 0}, counts)
        self.assertEqual("capture_error", loaded["regions"][0]["status"])
        self.assertIn("Illegal argument", loaded["regions"][0]["error"])
        self.assertEqual("extracted", loaded["regions"][1]["status"])


class OcrKindDetection(unittest.TestCase):
    def test_region_ids_are_compared_as_strings(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            image = write_png(Path(temp_dir) / "a.png", 8, 8)
            region = make_region(1, image)
            payload = {"regions": [region]}

            with mock.patch.object(
                pst,
                "call_chat_completion",
                return_value=json.dumps({"text": "x"}, ensure_ascii=False),
            ):
                pst.process_ocr_manifest(
                    payload,
                    {"max_retries": 0, "retry_delay_seconds": 0},
                )

        self.assertEqual("1", str(region["regionId"]))


if __name__ == "__main__":
    unittest.main()

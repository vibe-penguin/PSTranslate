import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import ps_text_translate as pst


class FakeResponse:
    def __init__(self, body: bytes, content_type: str):
        self.body = body
        self.headers = {"Content-Type": content_type}

    def read(self):
        return self.body

    def __iter__(self):
        return iter(self.body.splitlines(keepends=True))


def make_item(layer_id: str, text: str):
    layer = {
        "layerId": int(layer_id),
        "layerName": "Layer " + layer_id,
        "layerPath": "Group / Layer " + layer_id,
        "originalText": text,
        "translatedText": "",
        "status": "pending",
        "error": "",
    }
    return pst.prepare_translation_item(layer)


class PlaceholderTests(unittest.TestCase):
    def test_protect_and_restore_supported_placeholders(self):
        source = "HP %d {name}\\n<color=#fff>Text</color>"
        protected, placeholders = pst.protect_placeholders(source)

        self.assertNotEqual(source, protected)
        self.assertEqual(5, len(placeholders))
        pst.validate_placeholders(protected, placeholders)
        self.assertEqual(source, pst.restore_placeholders(protected, placeholders))

    def test_placeholder_token_does_not_collide_with_source_text(self):
        source = "Literal [[PST_PH_DEADBEEF_000]] and %s"
        protected, placeholders = pst.protect_placeholders(source)

        self.assertNotIn("[[PST_PH_DEADBEEF_000]]", protected)
        self.assertEqual(source, pst.restore_placeholders(protected, placeholders))

    def test_duplicate_placeholder_token_is_rejected(self):
        protected, placeholders = pst.protect_placeholders("Value: %s")
        token = next(iter(placeholders))

        with self.assertRaisesRegex(pst.TranslationError, "duplicated"):
            pst.validate_placeholders(protected + token, placeholders)


class ResponseTests(unittest.TestCase):
    def test_target_language_is_explicit_in_system_prompt(self):
        item = make_item("123", "チャームも揺らしたいです")

        messages = pst.build_batch_messages([item], "简体中文")

        self.assertIn("exact target language: 简体中文", messages[0]["content"])
        self.assertIn("never copy Japanese source text unchanged", messages[0]["content"])

    def test_compact_response_maps_by_layer_id(self):
        item = make_item("123", "Hello %s")
        token = next(iter(item["placeholders"]))
        raw = json.dumps({"translations": {"123": "你好 " + token}}, ensure_ascii=False)

        results, errors = pst.parse_batch_response(raw, [item])

        self.assertEqual("你好 %s", results["123"])
        self.assertEqual({}, errors)

    def test_non_string_translation_is_rejected(self):
        item = make_item("123", "Hello")
        raw = json.dumps({"translations": {"123": None}})

        results, errors = pst.parse_batch_response(raw, [item])

        self.assertEqual({}, results)
        self.assertRegex(errors["123"], "must be a string")

    def test_empty_translation_is_rejected(self):
        item = make_item("123", "Hello")
        raw = json.dumps({"translations": {"123": ""}})

        results, errors = pst.parse_batch_response(raw, [item])

        self.assertEqual({}, results)
        self.assertRegex(errors["123"], "is empty")

    def test_added_terminal_punctuation_is_removed(self):
        item = make_item("123", "Hello")
        raw = json.dumps({"translations": {"123": "你好。"}}, ensure_ascii=False)

        results, errors = pst.parse_batch_response(raw, [item])

        self.assertEqual("你好", results["123"])
        self.assertEqual({}, errors)

    def test_unchanged_japanese_is_rejected_for_simplified_chinese(self):
        item = make_item("123", "チャームも揺らしたいです")
        raw = json.dumps(
            {"translations": {"123": "チャームも揺らしたいです"}},
            ensure_ascii=False,
        )

        results, errors = pst.parse_batch_response(raw, [item], "简体中文")

        self.assertEqual({}, results)
        self.assertRegex(errors["123"], "unchanged Japanese")

    def test_translated_japanese_is_accepted_for_simplified_chinese(self):
        item = make_item("123", "チャームも揺らしたいです")
        raw = json.dumps(
            {"translations": {"123": "也想摇动挂饰"}},
            ensure_ascii=False,
        )

        results, errors = pst.parse_batch_response(raw, [item], "简体中文")

        self.assertEqual("也想摇动挂饰", results["123"])
        self.assertEqual({}, errors)

    def test_unchanged_japanese_check_does_not_apply_to_other_targets(self):
        item = make_item("123", "チャーム")
        raw = json.dumps(
            {"translations": {"123": "チャーム"}},
            ensure_ascii=False,
        )

        results, errors = pst.parse_batch_response(raw, [item], "日本語")

        self.assertEqual("チャーム", results["123"])
        self.assertEqual({}, errors)

    def test_streaming_chat_completion_reassembles_content(self):
        events = [
            {"choices": [{"delta": {"role": "assistant"}}]},
            {"choices": [{"delta": {"reasoning_content": "internal"}}]},
            {"choices": [{"delta": {"content": '{"translations":{"123":"你'}}]},
            {"choices": [{"delta": {"content": "好\"}}"}, "finish_reason": "stop"}]},
        ]
        lines = [
            ("data: " + json.dumps(event, ensure_ascii=False) + "\n").encode("utf-8")
            for event in events
        ]
        lines.append(b"data: [DONE]\n")

        content, event_count = pst.parse_streaming_chat_completion(lines)

        self.assertEqual('{"translations":{"123":"你好"}}', content)
        self.assertEqual(4, event_count)

    def test_truncated_chat_completion_is_rejected(self):
        raw = json.dumps(
            {
                "choices": [
                    {
                        "finish_reason": "length",
                        "message": {"content": '{"translations":{'},
                    }
                ]
            }
        )

        with self.assertRaisesRegex(pst.TranslationError, "finish_reason=length"):
            pst.parse_chat_completion_body(raw)

    def test_stream_requested_accepts_non_stream_json_response(self):
        body = json.dumps(
            {"choices": [{"message": {"content": "translated"}}]}
        ).encode("utf-8")
        response = FakeResponse(body, "application/json")

        content, mode, event_count = pst.read_chat_completion_response(response, True)

        self.assertEqual("translated", content)
        self.assertEqual("json", mode)
        self.assertEqual(1, event_count)


class PayloadTests(unittest.TestCase):
    def test_duplicate_layer_ids_are_rejected(self):
        payload = {
            "layers": [
                {"layerId": 7, "originalText": "A"},
                {"layerId": 7, "originalText": "B"},
            ]
        }

        with tempfile.TemporaryDirectory() as temp_dir:
            path = Path(temp_dir) / "layers.json"
            path.write_text(json.dumps(payload), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Duplicate layerId"):
                pst.load_json(path)

    def test_export_error_is_preserved_and_other_layers_continue(self):
        payload = {
            "layers": [
                {
                    "layerId": 1,
                    "originalText": "",
                    "translatedText": "",
                    "status": "export_error",
                    "error": "Photoshop read failed",
                },
                {
                    "layerId": 2,
                    "originalText": "123",
                    "translatedText": "",
                    "status": "pending",
                    "error": "",
                },
            ]
        }

        counts = pst.translate_payload(payload, {}, dry_run=False)

        self.assertEqual({"translated": 0, "skipped": 1, "failed": 1}, counts)
        self.assertEqual("export_error", payload["layers"][0]["status"])
        self.assertEqual("non_translatable", payload["layers"][1]["skipReason"])


class ConfigTests(unittest.TestCase):
    def write_config(self, directory: str, **overrides):
        config = {
            "base_url": "https://api.example.com/v1",
            "api_key": "file-key",
            "model": "test-model",
            "target_language": "简体中文",
        }
        config.update(overrides)
        path = Path(directory) / "config.json"
        path.write_text(json.dumps(config), encoding="utf-8")
        return path

    def test_environment_api_key_takes_precedence(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            path = self.write_config(temp_dir)
            with mock.patch.dict("os.environ", {"PST_LLM_API_KEY": "environment-key"}, clear=False):
                config = pst.load_config(path)

        self.assertEqual("environment-key", config["api_key"])

    def test_negative_retry_count_is_rejected(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            path = self.write_config(temp_dir, max_retries=-1)
            with self.assertRaisesRegex(ValueError, "max_retries"):
                pst.load_config(path)

    def test_transport_defaults_enable_streaming_and_short_connect_timeout(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            path = self.write_config(temp_dir)
            config = pst.load_config(path)

        self.assertTrue(config["stream"])
        self.assertEqual(pst.DEFAULT_CONNECT_TIMEOUT_SECONDS, config["connect_timeout_seconds"])
        self.assertEqual(pst.DEFAULT_TIMEOUT_SECONDS, config["timeout_seconds"])

    def test_non_boolean_stream_value_is_rejected(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            path = self.write_config(temp_dir, stream="true")
            with self.assertRaisesRegex(ValueError, "stream"):
                pst.load_config(path)


class TransportTests(unittest.TestCase):
    def test_deepseek_v4_payload_disables_thinking_and_enables_json_mode(self):
        config = {
            "base_url": "https://api.deepseek.com",
            "model": "deepseek-v4-flash",
            "temperature": 0.2,
        }

        payload = pst.build_chat_payload(config, [], True)

        self.assertEqual({"type": "disabled"}, payload["thinking"])
        self.assertEqual({"type": "json_object"}, payload["response_format"])

    def test_non_deepseek_payload_is_not_provider_specific(self):
        config = {
            "base_url": "https://api.example.com/v1",
            "model": "test-model",
        }

        payload = pst.build_chat_payload(config, [], True)

        self.assertNotIn("thinking", payload)
        self.assertNotIn("response_format", payload)

    def test_connection_uses_short_connect_timeout_then_read_timeout(self):
        fake_socket = mock.Mock()

        def fake_connect(connection):
            connection.sock = fake_socket

        with mock.patch.object(
            pst.http.client.HTTPConnection,
            "connect",
            autospec=True,
            side_effect=fake_connect,
        ):
            connection = pst.SplitTimeoutHTTPConnection(
                "api.example.com",
                connect_timeout=7,
                read_timeout=61,
            )
            self.assertEqual(7, connection.timeout)
            connection.connect()

        fake_socket.settimeout.assert_called_once_with(61)

    def test_stream_unsupported_detection_is_conservative(self):
        supported_error = pst.HTTPTranslationError(400, 'Unknown field "stream"')
        unrelated_error = pst.HTTPTranslationError(400, "Invalid model name")

        self.assertTrue(pst.stream_is_unsupported(supported_error))
        self.assertFalse(pst.stream_is_unsupported(unrelated_error))

    def test_stream_unsupported_response_falls_back_for_current_run(self):
        config = {"stream": True}
        unsupported = pst.HTTPTranslationError(400, "Streaming is unsupported")

        with mock.patch.object(
            pst,
            "perform_chat_completion_request",
            side_effect=[unsupported, "translated"],
        ) as perform:
            result = pst.call_chat_completion(config, [])

        self.assertEqual("translated", result)
        self.assertTrue(config["_stream_disabled"])
        self.assertEqual([True, False], [call.args[2] for call in perform.call_args_list])


class BatchTests(unittest.TestCase):
    def test_default_batch_size_splits_28_items_into_20_and_8(self):
        items = [make_item(str(index), "Text") for index in range(28)]

        batches = pst.build_batches(
            items,
            pst.DEFAULT_BATCH_SIZE,
            pst.DEFAULT_BATCH_MAX_CHARS,
        )

        self.assertEqual([20, 8], [len(batch) for batch in batches])

    def test_multilayer_timeout_splits_without_repeating_same_batch(self):
        items = [make_item(str(index), "Text") for index in range(4)]
        call_sizes = []

        def fake_translate(batch, config):
            call_sizes.append(len(batch))
            if len(batch) > 1:
                raise pst.TimeoutTranslationError("simulated timeout")
            return {batch[0]["layer_id"]: "译文"}, {}

        with mock.patch.object(pst, "translate_batch_once", side_effect=fake_translate):
            results, errors = pst.translate_batch_resilient(
                items,
                {},
                retries=2,
                retry_delay=0,
            )

        self.assertEqual([4, 2, 1, 1, 2, 1, 1], call_sizes)
        self.assertEqual(4, len(results))
        self.assertEqual({}, errors)

    def test_missing_layer_retries_only_missing_item(self):
        items = [make_item(str(index), "Text") for index in range(20)]
        requested_ids = []

        def fake_call(config, messages):
            request = json.loads(messages[1]["content"])
            layer_ids = [entry[0] for entry in request["items"]]
            requested_ids.append(layer_ids)
            response_ids = layer_ids[:-1] if len(requested_ids) == 1 else layer_ids
            return json.dumps(
                {"translations": {layer_id: "译文" for layer_id in response_ids}},
                ensure_ascii=False,
            )

        with mock.patch.object(pst, "call_chat_completion", side_effect=fake_call):
            results, errors = pst.translate_batch_resilient(
                items,
                {"target_language": "简体中文"},
                retries=2,
                retry_delay=0,
            )

        self.assertEqual([str(index) for index in range(20)], requested_ids[0])
        self.assertEqual(["19"], requested_ids[1])
        self.assertEqual(2, len(requested_ids))
        self.assertEqual(20, len(results))
        self.assertEqual({}, errors)

    def test_unchanged_japanese_retries_only_affected_item(self):
        items = [
            make_item("1", "チャームも揺らしたいです"),
            make_item("2", "Hello"),
        ]
        requested_ids = []

        def fake_call(config, messages):
            request = json.loads(messages[1]["content"])
            layer_ids = [entry[0] for entry in request["items"]]
            requested_ids.append(layer_ids)
            if len(requested_ids) == 1:
                return json.dumps(
                    {
                        "translations": {
                            "1": "チャームも揺らしたいです",
                            "2": "你好",
                        }
                    },
                    ensure_ascii=False,
                )
            return json.dumps(
                {"translations": {"1": "也想摇动挂饰"}},
                ensure_ascii=False,
            )

        with mock.patch.object(pst, "call_chat_completion", side_effect=fake_call):
            results, errors = pst.translate_batch_resilient(
                items,
                {"target_language": "简体中文"},
                retries=2,
                retry_delay=0,
            )

        self.assertEqual([["1", "2"], ["1"]], requested_ids)
        self.assertEqual("也想摇动挂饰", results["1"])
        self.assertEqual("你好", results["2"])
        self.assertEqual({}, errors)

    def test_partial_retry_budget_is_bounded(self):
        items = [make_item(str(index), "Text") for index in range(4)]
        requested_ids = []

        def fake_call(config, messages):
            request = json.loads(messages[1]["content"])
            layer_ids = [entry[0] for entry in request["items"]]
            requested_ids.append(layer_ids)
            translations = {
                layer_id: "译文"
                for layer_id in layer_ids
                if layer_id != "3"
            }
            return json.dumps({"translations": translations}, ensure_ascii=False)

        with mock.patch.object(pst, "call_chat_completion", side_effect=fake_call):
            results, errors = pst.translate_batch_resilient(
                items,
                {"target_language": "简体中文"},
                retries=2,
                retry_delay=0,
            )

        self.assertEqual([["0", "1", "2", "3"], ["3"], ["3"]], requested_ids)
        self.assertEqual(3, len(results))
        self.assertRegex(errors["3"], "Missing layerId")

    def test_placeholder_failure_retries_only_invalid_item(self):
        items = [make_item("1", "Value %s"), make_item("2", "World")]
        requested_ids = []

        def fake_call(config, messages):
            request = json.loads(messages[1]["content"])
            requested_ids.append([entry[0] for entry in request["items"]])
            translations = {}
            for layer_id, protected_text in request["items"]:
                if layer_id == "1" and len(requested_ids) == 1:
                    translations[layer_id] = "值"
                elif layer_id == "1":
                    token = pst.PROTECTED_TOKEN_RE.search(protected_text).group(0)
                    translations[layer_id] = "值 " + token
                else:
                    translations[layer_id] = "世界"
            return json.dumps({"translations": translations}, ensure_ascii=False)

        with mock.patch.object(pst, "call_chat_completion", side_effect=fake_call):
            results, errors = pst.translate_batch_resilient(
                items,
                {"target_language": "简体中文"},
                retries=2,
                retry_delay=0,
            )

        self.assertEqual([["1", "2"], ["1"]], requested_ids)
        self.assertEqual("值 %s", results["1"])
        self.assertEqual("世界", results["2"])
        self.assertEqual({}, errors)

    def test_unparseable_json_retries_full_batch(self):
        items = [make_item(str(index), "Text") for index in range(3)]
        requested_ids = []

        def fake_call(config, messages):
            request = json.loads(messages[1]["content"])
            layer_ids = [entry[0] for entry in request["items"]]
            requested_ids.append(layer_ids)
            if len(requested_ids) == 1:
                return "not JSON"
            return json.dumps(
                {"translations": {layer_id: "译文" for layer_id in layer_ids}},
                ensure_ascii=False,
            )

        with mock.patch.object(pst, "call_chat_completion", side_effect=fake_call):
            results, errors = pst.translate_batch_resilient(
                items,
                {"target_language": "简体中文"},
                retries=2,
                retry_delay=0,
            )

        self.assertEqual([["0", "1", "2"], ["0", "1", "2"]], requested_ids)
        self.assertEqual(3, len(results))
        self.assertEqual({}, errors)


if __name__ == "__main__":
    unittest.main()

"""Offline image-service contracts, using real Pillow operations on synthetic images."""

import base64
import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from PIL import Image


SERVICES = Path(__file__).resolve().parents[3] / "feng_services"
BAD_IMAGE = "data:image/png;base64,bm90LWFuLWltYWdl"


class ImageServiceCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.output = self.root / "Infinite-Canvas" / "output"
        self.source = self.root / "sample.png"
        image = Image.new("RGB", (40, 32), "white")
        image.paste((20, 40, 60), (8, 8, 32, 24))
        image.save(self.source)
        self.src = str(self.source)

        self.requests = Mock()
        dependencies = patch.dict(sys.modules, requests=self.requests, rembg=None)
        dependencies.start()
        self.addCleanup(dependencies.stop)

        name = self.service_name + "_service"
        spec = importlib.util.spec_from_file_location(name, SERVICES / (name + ".py"))
        self.service = importlib.util.module_from_spec(spec)
        # These services create ../Infinite-Canvas/output at import time. Relocate
        # __file__ before executing the actual source, not after a normal import.
        self.service.__file__ = str(self.root / "ext" / "feng_services" / (name + ".py"))
        spec.loader.exec_module(self.service)
        self.assertEqual(Path(self.service.OUTPUT_DIR), self.output)

    def read_output(self, url, expected_format="PNG"):
        filename = Path(url).name
        self.assertEqual(url, "/output/" + filename)
        with Image.open(self.output / filename) as image:
            self.assertEqual(image.format, expected_format)
            return image.copy()

    def check_invalid_sources(self, process):
        for source in ("", BAD_IMAGE, str(self.root / "missing.png")):
            with self.subTest(source=source):
                result = process(source)
                self.assertFalse(result["success"])
                self.assertTrue(result["error"])
        self.requests.get.assert_not_called()
        url = "https://example.invalid/unavailable.png"
        self.requests.get.return_value.status_code = 503
        result = process(url)
        self.requests.get.assert_called_once_with(url, timeout=15)
        self.assertFalse(result["success"])
        self.assertIn("503", result["error"])
        self.assertEqual(list(self.output.iterdir()), [])


class MattingTests(ImageServiceCase):
    service_name = "matting"

    def test_solid_floodfill_keeps_enclosed_white_region(self):
        with Image.open(self.source) as image:
            ring = image.copy()
        ring.paste("white", (16, 12, 24, 20))
        ring.save(self.root / "ring.png")
        result = self.service.process_matting(str(self.root / "ring.png"))
        self.assertTrue(result["success"])
        self.assertEqual(result["url"], "/output/" + result["filename"])
        self.assertEqual((result["width"], result["height"]), ring.size)
        output = self.read_output(result["url"])
        self.assertEqual(output.size, ring.size)
        self.assertEqual(output.mode, "RGBA")
        self.assertEqual(output.getpixel((0, 0))[3], 0)
        self.assertEqual(output.getpixel((20, 16)), (255, 255, 255, 255))

    def test_chroma_mask_shrinks_or_grows_with_signed_radius(self):
        data_url = "data:image/png;base64," + base64.b64encode(self.source.read_bytes()).decode()
        for radius, box in ((-1, (9, 9, 31, 23)), (0, (8, 8, 32, 24)), (1, (7, 7, 33, 25))):
            with self.subTest(radius=radius):
                result = self.service.process_matting(
                    data_url, model_name="chroma_key", output_mode="mask", erode_dilate=radius
                )
                mask = self.read_output(result["url"])
                self.assertEqual(mask.mode, "RGB")
                self.assertEqual(mask.getbbox(), box)
                self.assertEqual(mask.getpixel((20, 16)), (255, 255, 255))

    def test_solid_replacement_is_rgb_jpeg(self):
        result = self.service.process_matting(
            self.src, model_name="chroma_key", output_mode="solid", solid_color="#0066cc"
        )
        image = self.read_output(result["url"], "JPEG")
        self.assertEqual(image.mode, "RGB")
        for actual, expected in zip(image.getpixel((0, 0)), (0, 102, 204)):
            self.assertAlmostEqual(actual, expected, delta=5)  # JPEG is lossy.

    def test_unavailable_rembg_falls_back_to_local_model(self):
        result = self.service.process_matting(self.src, model_name="u2net_human")
        self.assertTrue(result["success"])
        self.assertIn("ecommerce_solid", result["used_model"])
        self.assertEqual(self.read_output(result["url"]).getpixel((0, 0))[3], 0)

    def test_batch_preserves_failed_items_in_input_order(self):
        result = self.service.process_matting_batch([BAD_IMAGE, self.src], output_mode="mask")
        self.assertTrue(result["success"])
        self.assertEqual(result["total"], 2)
        self.assertEqual([item["success"] for item in result["results"]], [False, True])
        self.assertEqual(result["results"][1]["output_mode"], "mask")
        self.assertFalse(self.service.process_matting_batch([])["success"])

    def test_invalid_sources_do_not_write_output(self):
        self.check_invalid_sources(self.service.process_matting)


class UpscaleTests(ImageServiceCase):
    service_name = "upscale"

    def setUp(self):
        super().setUp()
        self.service._try_realesrgan_ncnn = Mock(return_value=False)

    def test_local_modes_clamp_scale_and_save_reported_dimensions(self):
        for mode, requested, scale in (("lanczos_hq", -1, 2), ("bicubic", 3, 3), ("bicubic", 9, 8)):
            with self.subTest(mode=mode, requested=requested):
                result = self.service.process_upscale(self.src, model_name=mode, scale=requested)
                self.assertTrue(result["success"])
                self.assertEqual(result["used_model"], mode)
                self.assertEqual(result["scale"], scale)
                self.assertEqual((result["orig_width"], result["orig_height"]), (40, 32))
                size = (40 * scale, 32 * scale)
                self.assertEqual((result["target_width"], result["target_height"]), size)
                self.assertEqual(result["url"], "/output/" + result["filename"])
                self.assertEqual(self.read_output(result["url"]).size, size)
        self.service._try_realesrgan_ncnn.assert_not_called()

    def test_unavailable_ncnn_falls_back_to_lanczos(self):
        result = self.service.process_upscale(self.src, model_name="realesrgan_x4plus", scale=4)
        self.service._try_realesrgan_ncnn.assert_called_once_with(
            self.src, str(self.output / result["filename"]), scale=4, model_name="realesrgan-x4plus"
        )
        self.assertIn("Lanczos", result["used_model"])
        self.assertEqual(self.read_output(result["url"]).size, (160, 128))

    def test_batch_reports_partial_and_total_failure(self):
        batch = self.service.process_upscale_batch
        result = batch([self.src, BAD_IMAGE], model_name="bicubic", scale=3)
        self.assertTrue(result["success"])
        self.assertEqual(result["total"], 2)
        self.assertEqual([item["success"] for item in result["results"]], [True, False])
        self.assertEqual(result["results"][0]["target_width"], 120)
        self.assertFalse(batch([BAD_IMAGE])["success"])

    def test_invalid_sources_do_not_write_output(self):
        self.check_invalid_sources(self.service.process_upscale)


class OutpaintTests(ImageServiceCase):
    service_name = "outpaint"

    def setUp(self):
        super().setUp()
        self.service.call_ai_inpaint_model = self.ai = Mock()

    def test_asymmetric_padding_offsets_original_and_inverts_mask(self):
        result = self.service.process_outpaint(
            self.src, top=2, bottom=4, left=3, right=1, fill_mode="transparent"
        )
        self.ai.assert_not_called()
        self.assertEqual(result["original_size"], [40, 32])
        self.assertEqual(result["target_size"], [44, 38])
        image = self.read_output(result["url"])
        self.assertEqual(image.size, (44, 38))
        self.assertEqual(image.getchannel("A").getbbox(), (3, 2, 43, 34))
        with Image.open(self.source) as original:
            self.assertEqual(image.crop((3, 2, 43, 34)).convert("RGB").tobytes(), original.tobytes())
        mask = self.read_output(result["mask_url"])
        self.assertEqual(mask.mode, "L")
        self.assertEqual(mask.size, image.size)
        self.assertEqual(mask.getpixel((3, 2)), 0)
        self.assertEqual(mask.getpixel((2, 2)), 255)
        self.assertEqual(mask.histogram()[0], 40 * 32)
        self.assertEqual(mask.histogram()[255], 44 * 38 - 40 * 32)

    def test_solid_padding_clamps_negative_margins_and_can_omit_mask(self):
        result = self.service.process_outpaint(
            self.src, top=-3, right=5, fill_mode="solid", solid_color="#abc", generate_mask=False
        )
        self.ai.assert_not_called()
        self.assertIsNone(result["mask_url"])
        self.assertEqual(result["expanded_px"], {"top": 0, "bottom": 0, "left": 0, "right": 5})
        image = self.read_output(result["url"])
        self.assertEqual(image.size, (45, 32))
        self.assertEqual(image.getpixel((44, 0)), (170, 187, 204, 255))
        self.assertEqual(len(list(self.output.iterdir())), 1)

    def test_zero_expansion_skips_ai_and_returns_black_mask(self):
        result = self.service.process_outpaint(self.src, fill_mode="ai_outpaint_model")
        self.ai.assert_not_called()
        self.assertEqual(result["target_size"], [40, 32])
        self.assertIsNone(self.read_output(result["mask_url"]).getbbox())

    def test_explicit_run_model_forces_mask_and_returns_model_url(self):
        self.ai.return_value = ("/output/mock-model.png", None)
        result = self.service.process_outpaint(
            self.src, left=2, fill_mode="solid", generate_mask=False, run_model=True,
            prompt="sky", provider_id="mock", model="test",
        )
        self.assertTrue(result["success"])
        self.assertEqual(result["url"], "/output/mock-model.png")
        for key in ("base_padded_url", "mask_url"):
            self.assertEqual(self.read_output(result[key]).size, (42, 32))
        self.ai.assert_called_once_with(
            padded_url=result["base_padded_url"], mask_url=result["mask_url"], width=42, height=32,
            prompt="sky", provider_id="mock", model="test", orig_image_source=self.src,
            top=0, bottom=0, left=2, right=0,
        )

    def test_model_failure_removes_padding_and_does_not_claim_success(self):
        self.ai.return_value = (None, "offline failure")
        result = self.service.process_outpaint(self.src, bottom=3, fill_mode="ai_outpaint_model")
        self.ai.assert_called_once()
        self.assertFalse(result["success"])
        self.assertIn("offline failure", result["error"])
        self.assertIsNone(result["url"])
        self.assertIsNone(result["base_padded_url"])
        self.assertEqual(list(self.output.iterdir()), [self.output / Path(result["mask_url"]).name])

    def test_batch_separates_successes_and_errors(self):
        result = self.service.process_outpaint_batch([BAD_IMAGE, self.src], top=2, fill_mode="ai_outpaint")
        self.ai.assert_not_called()
        self.assertTrue(result["success"])
        self.assertEqual((result["total"], result["completed"], result["failed"]), (2, 1, 1))
        self.assertEqual(result["errors"][0]["source"], BAD_IMAGE)
        self.assertEqual(result["urls"], [result["results"][0]["url"]])
        self.assertEqual(self.read_output(result["urls"][0]).size, (40, 34))

    def test_invalid_sources_do_not_write_output(self):
        self.check_invalid_sources(self.service.process_outpaint)
        self.ai.assert_not_called()

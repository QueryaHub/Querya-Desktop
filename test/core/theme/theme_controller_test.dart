// A loaded shared CI runner (two suites at once) stretched the theme
// registry/controller scans past the default 30 s timeout — file-level
// headroom for the flaky "TimeoutException after 0:00:30" family.
@Timeout(Duration(seconds: 120))
library;

import 'package:flutter/widgets.dart';
import 'dart:async';
import 'dart:io';

import 'package:flutter/material.dart' as material;
import 'package:flutter_test/flutter_test.dart';
import 'package:path/path.dart' as p;
import 'package:path_provider_platform_interface/path_provider_platform_interface.dart';
import 'package:querya_desktop/core/storage/app_settings.dart';
import 'package:querya_desktop/core/storage/local_db.dart';
import 'package:querya_desktop/core/theme/parser/color_parser.dart';
import 'package:querya_desktop/core/theme/querya_theme.dart';
import 'package:querya_desktop/core/theme/querya_theme_preset.dart';
import 'package:querya_desktop/core/theme/theme_controller.dart';
import 'package:querya_desktop/core/theme/theme_import_service.dart';
import 'package:querya_desktop/core/theme/theme_load_result.dart';
import 'package:querya_desktop/core/theme/theme_definition.dart';
import 'package:querya_desktop/core/extensions/extension_paths.dart';
import 'package:querya_desktop/core/extensions/local_extension_registry.dart';
import 'package:querya_desktop/core/theme/theme_registry_service.dart';

class _FakePathProvider extends PathProviderPlatform {
  _FakePathProvider(this._root);
  final String _root;

  @override
  Future<String?> getApplicationSupportPath() async => _root;

  @override
  Future<String?> getTemporaryPath() async => _root;

  @override
  Future<String?> getApplicationDocumentsPath() async => _root;
}

Future<void> _copyFixture(String fixtureName, File destination) async {
  final source = File(p.join('test/fixtures/themes', fixtureName));
  await destination.writeAsString(await source.readAsString());
}

class _GatedRegistryService extends ThemeRegistryService {
  _GatedRegistryService({
    required super.userThemesDirectory,
    required super.importedThemesDirectory,
  });

  final gate = Completer<void>();

  @override
  Future<List<ThemeDefinition>> loadThemeDefinitions({
    bool reloadExtensions = true,
  }) async {
    await gate.future;
    return super.loadThemeDefinitions(reloadExtensions: reloadExtensions);
  }
}

Future<String> _fixtureAssetLoader(String assetPath) async {
  final fileName = p.basename(assetPath);
  return File(p.join('test/fixtures/themes', fileName)).readAsString();
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late Directory tempDir;
  late Directory themesDir;
  late Directory importedDir;
  late ThemeRegistryService registry;

  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    tempDir =
        await Directory.systemTemp.createTemp('querya_theme_controller_test_');
    PathProviderPlatform.instance = _FakePathProvider(tempDir.path);
    await LocalDb.initFfi();
  });

  setUp(() async {
    themesDir = Directory(p.join(tempDir.path, 'themes'));
    importedDir = Directory(p.join(themesDir.path, 'imported'));
    await importedDir.create(recursive: true);

    final extDir = Directory(p.join(tempDir.path, 'extensions'));
    ExtensionPaths.mockExtensionsDirectory = extDir;
    if (await extDir.exists()) {
      await extDir.delete(recursive: true);
    }
    await extDir.create(recursive: true);
    await LocalExtensionRegistry.instance.reload();

    registry = ThemeRegistryService(
      userThemesDirectory: () async => themesDir,
      importedThemesDirectory: () async => importedDir,
      assetLoader: _fixtureAssetLoader,
    );
    ThemeController.instance.setRegistryServiceForTest(registry);
  });

  tearDownAll(() async {
    await LocalDb.instance.close();
    if (await tempDir.exists()) {
      await tempDir.delete(recursive: true);
    }
  });

  tearDown(() async {
    if (await themesDir.exists()) {
      await themesDir.delete(recursive: true);
    }
    final extDir = ExtensionPaths.mockExtensionsDirectory;
    if (extDir != null && await extDir.exists()) {
      await extDir.delete(recursive: true);
    }
    ExtensionPaths.mockExtensionsDirectory = null;
    await LocalExtensionRegistry.instance.reload();
    await ThemeController.instance.resetToDefaults();
    ThemeController.instance.setRegistryServiceForTest(ThemeRegistryService());
  });

  test('load defaults to dark preset', () async {
    final c = ThemeController.instance;
    await c.load();
    expect(c.themeMode, material.ThemeMode.dark);
    expect(c.preset, QueryaThemePreset.queryaDark);
    expect(c.activeTheme, QueryaTheme.darkDefault);
    expect(c.isLoaded, isTrue);
    expect(
        c.availableThemes.map((theme) => theme.id),
        containsAll([
          ThemeController.builtinQueryaDarkId,
          ThemeController.builtinQueryaLightId,
        ]));
    expect(c.effectiveSelectedThemeId, ThemeController.builtinQueryaDarkId);
  });

  test('setThemeMode light persists and updates activeTheme', () async {
    final c = ThemeController.instance;
    await c.load();
    await c.setThemeMode(material.ThemeMode.light);
    expect(c.activeTheme, QueryaTheme.lightDefault);
    expect(await AppSettings.instance.getThemeMode(), material.ThemeMode.light);
    expect(
      await AppSettings.instance.getThemePreset(),
      QueryaThemePreset.queryaLight,
    );
  });

  test('resetToDefaults restores dark', () async {
    final c = ThemeController.instance;
    await c.load();
    await c.setThemeMode(material.ThemeMode.light);
    await c.resetToDefaults();
    expect(c.themeMode, material.ThemeMode.dark);
    expect(c.activeTheme, QueryaTheme.darkDefault);
  });

  test('setWorkbenchColor overrides sidebar and persists', () async {
    final c = ThemeController.instance;
    await c.load();
    await c.setWorkbenchColor(
      'sideBar.background',
      const Color(0xFFFF0000),
    );
    expect(
      c.activeTheme.workbench.sidebarBackground,
      const Color(0xFFFF0000),
    );
    expect(
      (await AppSettings.instance
          .getThemeColorOverrides())['sideBar.background'],
      '#ff0000',
    );

    await c.clearColorOverrides();
    expect(c.userColorOverrides, isEmpty);
    expect(
      c.activeTheme.workbench.sidebarBackground,
      QueryaTheme.darkDefault.workbench.sidebarBackground,
    );
  });

  test('setThemeAnimationEnabled persists and reset clears', () async {
    final c = ThemeController.instance;
    await c.load();
    expect(c.themeAnimationEnabled, isFalse);

    await c.setThemeAnimationEnabled(true);
    expect(c.themeAnimationEnabled, isTrue);
    expect(await AppSettings.instance.getThemeAnimationEnabled(), isTrue);

    await c.resetToDefaults();
    expect(c.themeAnimationEnabled, isFalse);
    expect(await AppSettings.instance.getThemeAnimationEnabled(), isFalse);
  });

  test('clearColorOverrides does not reset theme mode', () async {
    final c = ThemeController.instance;
    await c.load();
    await c.setThemeMode(material.ThemeMode.light);
    await c.setWorkbenchColor('editor.background', const Color(0xFF111111));
    await c.clearColorOverrides();
    expect(c.themeMode, material.ThemeMode.light);
    expect(c.activeTheme, QueryaTheme.lightDefault);
  });

  group('registry integration', () {
    test('setThemeById applies registry theme and persists selection',
        () async {
      final c = ThemeController.instance;
      await _copyFixture(
        'querya_custom_dark.json',
        File(p.join(themesDir.path, 'querya_custom_dark.json')),
      );
      await c.load();

      await c.setThemeById('fixture-custom-dark');

      expect(c.selectedThemeId, 'fixture-custom-dark');
      expect(c.selectedThemeLoadError, isNull);
      expect(c.activeTheme.colors.primary, parseQueryaThemeColor('#38BDF8'));
      expect(await AppSettings.instance.getSelectedThemeId(),
          'fixture-custom-dark');
      expect(
        await AppSettings.instance.getSelectedThemeSource(),
        'filesystem',
      );
    });

    test('setThemeById pins dark mode for hc themes (#2388)', () async {
      final c = ThemeController.instance;
      for (final type in ['hc', 'hcLight']) {
        final id = 'rule-hc-$type';
        await File(p.join(themesDir.path, '$id.json')).writeAsString('''
{
  "schema": "querya.theme.v1",
  "id": "$id",
  "name": "Rule $type",
  "type": "$type",
  "shadcn_colors": {},
  "editor_colors": {}
}
''');
      }
      await c.load();

      for (final type in ['hc', 'hcLight']) {
        await c.setThemeById('rule-hc-$type');

        expect(c.selectedThemeLoadError, isNull, reason: type);
        expect(c.activeTheme.brightness, material.Brightness.dark,
            reason: type);
        // Registry scan → mode mapping: the canonical rule (type != 'light'
        // => dark) pins the mode dark, and it persists.
        expect(c.themeMode, material.ThemeMode.dark, reason: type);
        expect(
          await AppSettings.instance.getThemeMode(),
          material.ThemeMode.dark,
          reason: type,
        );
      }
    });

    test('previewThemeById does not change activeTheme', () async {
      final c = ThemeController.instance;
      await _copyFixture(
        'querya_custom_dark.json',
        File(p.join(themesDir.path, 'querya_custom_dark.json')),
      );
      await c.load();

      final before = c.activeTheme;
      final preview = await c.previewThemeById('fixture-custom-dark');

      expect(preview, isA<ThemeLoadSuccess>());
      expect(c.activeTheme, same(before));
      expect(c.selectedThemeId, isNull);
    });

    test(
        'broken selected id falls back to Querya Dark without clearing settings',
        () async {
      final c = ThemeController.instance;
      await AppSettings.instance.setSelectedThemeId('missing-theme');
      await AppSettings.instance.setSelectedThemeSource('filesystem');
      await AppSettings.instance
          .setSelectedThemePath('/tmp/missing-theme.json');
      await AppSettings.instance.setThemePreset(QueryaThemePreset.queryaLight);

      await c.load();

      expect(c.activeTheme, QueryaTheme.darkDefault);
      expect(
        c.selectedThemeLoadError,
        ThemeController.selectedThemeStartupFallbackMessage,
      );
      expect(await AppSettings.instance.getSelectedThemeId(), 'missing-theme');
      expect(
        await AppSettings.instance.getThemePreset(),
        QueryaThemePreset.queryaLight,
      );
    });

    test('missing theme file on startup falls back to Querya Dark', () async {
      final c = ThemeController.instance;
      final themeFile = File(p.join(themesDir.path, 'querya_custom_dark.json'));
      await _copyFixture('querya_custom_dark.json', themeFile);
      await c.load();
      await c.setThemeById('fixture-custom-dark');
      final extDir = ExtensionPaths.mockExtensionsDirectory!;
      await Directory(p.join(extDir.path, 'fixture-custom-dark'))
          .delete(recursive: true);

      await c.load();

      expect(c.activeTheme, QueryaTheme.darkDefault);
      expect(
        c.selectedThemeLoadError,
        ThemeController.selectedThemeStartupFallbackMessage,
      );
      expect(c.selectedThemeId, 'fixture-custom-dark');
      expect(await AppSettings.instance.getSelectedThemeId(),
          'fixture-custom-dark');
    });

    test('invalid theme file skipped on startup falls back to Querya Dark',
        () async {
      final c = ThemeController.instance;
      final themeFile = File(p.join(themesDir.path, 'broken-theme.json'));
      await _copyFixture('querya_custom_invalid_missing_id.json', themeFile);
      await AppSettings.instance.setSelectedThemeId('broken-theme');
      await AppSettings.instance.setSelectedThemeSource('filesystem');
      await AppSettings.instance.setSelectedThemePath(themeFile.path);

      await c.load();

      expect(c.activeTheme, QueryaTheme.darkDefault);
      expect(
        c.selectedThemeLoadError,
        ThemeController.selectedThemeStartupFallbackMessage,
      );
      expect(await AppSettings.instance.getSelectedThemeId(), 'broken-theme');
    });

    test('valid theme selection after startup failure clears error', () async {
      final c = ThemeController.instance;
      await AppSettings.instance.setSelectedThemeId('missing-theme');
      await AppSettings.instance.setSelectedThemeSource('filesystem');
      await c.load();
      expect(c.selectedThemeLoadError, isNotNull);

      final extDir = ExtensionPaths.mockExtensionsDirectory!;
      final themeExt = Directory(p.join(extDir.path, 'fixture-custom-dark'));
      await themeExt.create();
      await File(p.join('test/fixtures/themes', 'querya_custom_dark.json'))
          .copy(p.join(themeExt.path, 'theme.json'));
      await File(p.join(themeExt.path, 'manifest.json')).writeAsString('''{
        "schema": "querya.extension.v1",
        "id": "fixture-custom-dark",
        "name": "Fixture Custom Dark",
        "version": "1.0.0",
        "publisher": "Querya",
        "type": "theme",
        "main": "theme.json"
      }''');
      await c.loadAvailableThemes();
      await c.setThemeById('fixture-custom-dark');

      expect(c.selectedThemeLoadError, isNull);
      expect(c.activeTheme.colors.primary, parseQueryaThemeColor('#38BDF8'));
    });

    test('setPreset clears registry selection', () async {
      final c = ThemeController.instance;
      await _copyFixture(
        'querya_custom_dark.json',
        File(p.join(themesDir.path, 'querya_custom_dark.json')),
      );
      await c.load();
      await c.setThemeById('fixture-custom-dark');
      expect(c.selectedThemeId, 'fixture-custom-dark');

      await c.setPreset(QueryaThemePreset.queryaLight);

      expect(c.selectedThemeId, isNull);
      expect(c.activeTheme, QueryaTheme.lightDefault);
      expect(await AppSettings.instance.getSelectedThemeId(), isNull);
    });

    test(
        'setThemeMode clears conflicting registry selection and aligns preset (#1577)',
        () async {
      final c = ThemeController.instance;
      await _copyFixture(
        'querya_custom_dark.json',
        File(p.join(themesDir.path, 'querya_custom_dark.json')),
      );
      await c.load();
      await c.setThemeById('fixture-custom-dark');
      expect(c.selectedThemeId, 'fixture-custom-dark');
      expect(c.activeTheme.brightness, Brightness.dark);

      await c.setThemeMode(material.ThemeMode.light);

      expect(c.selectedThemeId, isNull);
      expect(c.activeTheme, QueryaTheme.lightDefault);
      expect(c.preset, QueryaThemePreset.queryaLight);
      expect(await AppSettings.instance.getSelectedThemeId(), isNull);
    });

    test('setThemeById applies built-in asset theme from registry', () async {
      final c = ThemeController.instance;
      await c.load();

      await c.setThemeById('cyberpunk-neon');

      expect(c.selectedThemeId, 'cyberpunk-neon');
      expect(c.selectedThemeLoadError, isNull);
      expect(c.activeTheme.brightness, Brightness.dark);
      expect(c.activeTheme.editor.background, parseQueryaThemeColor('#0a0a14'));
      expect(await AppSettings.instance.getSelectedThemeId(), 'cyberpunk-neon');
      expect(await AppSettings.instance.getSelectedThemeSource(), 'builtin');
    });

    test('setThemeById applies built-in Querya Light preset', () async {
      final c = ThemeController.instance;
      await c.load();

      await c.setThemeById(ThemeController.builtinQueryaLightId);

      expect(c.preset, QueryaThemePreset.queryaLight);
      expect(c.selectedThemeId, isNull);
      expect(c.effectiveSelectedThemeId, ThemeController.builtinQueryaLightId);
      expect(c.activeTheme, QueryaTheme.lightDefault);
      expect(await AppSettings.instance.getSelectedThemeId(), isNull);
    });

    test('previewThemeById returns built-in theme without registry file',
        () async {
      final c = ThemeController.instance;
      await c.load();

      final result =
          await c.previewThemeById(ThemeController.builtinQueryaDarkId);

      expect(result, isA<ThemeLoadSuccess>());
      expect((result as ThemeLoadSuccess).theme, QueryaTheme.darkDefault);
    });

    test('resetToDefaults keeps built-in themes in picker list', () async {
      final c = ThemeController.instance;
      await c.load();
      await c.setThemeMode(material.ThemeMode.light);
      await c.resetToDefaults();

      expect(
          c.availableThemes.map((theme) => theme.id),
          containsAll([
            ThemeController.builtinQueryaDarkId,
            ThemeController.builtinQueryaLightId,
            'cyberpunk-neon',
          ]));
      expect(c.effectiveSelectedThemeId, ThemeController.builtinQueryaDarkId);
    });
  });

  group('loadAvailableThemes', () {
    test('picks up newly added filesystem theme', () async {
      final c = ThemeController.instance;
      await c.load();
      final beforeCount = c.availableThemes.length;

      final extDir = ExtensionPaths.mockExtensionsDirectory!;
      final themeExt = Directory(p.join(extDir.path, 'fixture-custom-dark'));
      await themeExt.create();
      await File(p.join('test/fixtures/themes', 'querya_custom_dark.json'))
          .copy(p.join(themeExt.path, 'theme.json'));
      await File(p.join(themeExt.path, 'manifest.json')).writeAsString('''{
        "schema": "querya.extension.v1",
        "id": "fixture-custom-dark",
        "name": "Fixture Custom Dark",
        "version": "1.0.0",
        "publisher": "Querya",
        "type": "theme",
        "main": "theme.json"
      }''');
      await c.loadAvailableThemes();

      expect(c.availableThemes.length, greaterThan(beforeCount));
      expect(
        c.availableThemes.map((theme) => theme.id),
        contains('fixture-custom-dark'),
      );
      expect(c.isLoadingAvailableThemes, isFalse);
    });

    test('preserves active registry theme without reloading from disk',
        () async {
      final c = ThemeController.instance;
      await _copyFixture(
        'querya_custom_dark.json',
        File(p.join(themesDir.path, 'querya_custom_dark.json')),
      );
      await c.load();
      await c.setThemeById('fixture-custom-dark');
      final before = c.activeTheme;

      final extDir = ExtensionPaths.mockExtensionsDirectory!;
      await File(p.join(extDir.path, 'fixture-custom-dark', 'theme.json'))
          .writeAsString('not valid theme json');

      await c.loadAvailableThemes();

      expect(c.activeTheme, same(before));
      expect(c.selectedThemeId, 'fixture-custom-dark');
    });

    test('sets isLoadingAvailableThemes while refresh is in progress',
        () async {
      final c = ThemeController.instance;
      await c.load();

      final gated = _GatedRegistryService(
        userThemesDirectory: () async => themesDir,
        importedThemesDirectory: () async => importedDir,
      );
      c.setRegistryServiceForTest(gated);

      final refresh = c.loadAvailableThemes();
      expect(c.isLoadingAvailableThemes, isTrue);

      gated.gate.complete();
      await refresh;

      expect(c.isLoadingAvailableThemes, isFalse);
    });

    test('importRegistryThemeFile adds theme to registry and selects it',
        () async {
      final c = ThemeController.instance;
      await c.load();
      final source =
          File(p.join('test/fixtures/themes', 'querya_custom_dark.json'));

      final result = await c.importRegistryThemeFile(source.path);

      expect(result, isA<ThemeDefinitionImportSuccess>());
      expect(c.selectedThemeId, 'fixture-custom-dark');
      expect(
        c.availableThemes.map((theme) => theme.id),
        contains('fixture-custom-dark'),
      );
      expect(c.activeTheme.colors.primary, parseQueryaThemeColor('#38BDF8'));
    });
  });

  group('material.ThemeMode.system platform brightness listener (#899)', () {
    test(
        'listens to platform brightness when material.ThemeMode.system and updates activeTheme',
        () async {
      final c = ThemeController.instance;
      await c.load();

      // Initially not system, so should not observe
      await c.setThemeMode(material.ThemeMode.dark);
      expect(c.isObservingPlatformBrightness, isFalse);

      // Set to system mode with dark platform brightness
      TestWidgetsFlutterBinding.instance.platformDispatcher
          .platformBrightnessTestValue = Brightness.dark;
      await c.setThemeMode(material.ThemeMode.system);
      expect(c.themeMode, material.ThemeMode.system);
      expect(c.isObservingPlatformBrightness, isTrue);
      expect(c.activeTheme.brightness, Brightness.dark);

      // Track listener notifications
      var notifyCount = 0;
      void listener() => notifyCount++;
      c.addListener(listener);

      try {
        // Change platform brightness to light
        TestWidgetsFlutterBinding.instance.platformDispatcher
            .platformBrightnessTestValue = Brightness.light;
        c.didChangePlatformBrightness();

        expect(notifyCount, 1);
        expect(c.activeTheme.brightness, Brightness.light);

        // Repeating same brightness does not fire redundant notification
        c.didChangePlatformBrightness();
        expect(notifyCount, 1);

        // Change back to dark
        TestWidgetsFlutterBinding.instance.platformDispatcher
            .platformBrightnessTestValue = Brightness.dark;
        c.didChangePlatformBrightness();
        expect(notifyCount, 2);
        expect(c.activeTheme.brightness, Brightness.dark);

        // Switching away from system unregisters observer
        await c.setThemeMode(material.ThemeMode.light);
        expect(c.isObservingPlatformBrightness, isFalse);
      } finally {
        c.removeListener(listener);
        TestWidgetsFlutterBinding.instance.platformDispatcher
            .clearPlatformBrightnessTestValue();
      }
    });

    test('cleans up brightness observer on resetToDefaults', () async {
      final c = ThemeController.instance;
      await c.load();
      await c.setThemeMode(material.ThemeMode.system);
      expect(c.isObservingPlatformBrightness, isTrue);

      await c.resetToDefaults();
      expect(c.themeMode, material.ThemeMode.dark);
      expect(c.isObservingPlatformBrightness, isFalse);
    });
  });
}

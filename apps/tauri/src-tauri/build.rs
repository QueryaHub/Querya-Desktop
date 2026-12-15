fn main() {
    tauri_build::build();

    // #2380: comctl32 v6 for the TEST exes. tauri-build attaches its
    // Windows resource (icon, version info, Common-Controls v6 manifest)
    // through embed-resource's `rustc-link-arg-bins` — BINS only; test
    // targets linked with link.exe's manifest-less default bound
    // comctl32.dll v5.82, whose exports lack the four v6-only imports the
    // lib pulls in (TaskDialogIndirect + the Set/Remove/DefWindowSubclass
    // trio) → 0xc0000139 at load.
    //
    // The channel: `rustc-link-arg-tests` never reaches the lib unit-test
    // unit (cargo 1.100 marker experiment), while the PLAIN key does —
    // and the plain key hits the bins too, where any second copy of
    // tauri's resource collides in CVTRES (MANIFEST, VERSION). So ours is
    // manifest-only under resource ID 2 (ISOLATIONAWARE_MANIFEST_RESOURCE_ID
    // — the loader's fallback when CREATEPROCESS_MANIFEST_RESOURCE_ID
    // (id 1) is absent): no key duplicates tauri's (1, 0x0409) on the
    // bins, and the test exes still carry a manifest. An id-1 line with
    // an explicit 0x0419 language was the first idea — rc.exe takes the
    // LANGID token as a filename (RC2135), and link.exe's own
    // /MANIFESTINPUT embeds as (1, 0x0409) anyway.
    #[cfg(windows)]
    {
        const XML: &str = r#"<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <dependency>
    <dependentAssembly>
      <assemblyIdentity
        type="win32"
        name="Microsoft.Windows.Common-Controls"
        version="6.0.0.0"
        processorArchitecture="*"
        publicKeyToken="6595b64144ccf1df"
        language="*"
      />
    </dependentAssembly>
  </dependency>
</assembly>
"#;
        let out = std::env::var("OUT_DIR").unwrap();
        let xml = format!("{out}/querya-test-manifest.xml");
        std::fs::write(&xml, XML).unwrap();
        // rc.exe resolves data-file paths against its cwd — absolute
        // (slash) paths keep it independent of where rc runs.
        let rc = format!("{out}/querya-test-manifest.rc");
        std::fs::write(
            &rc,
            format!("2 24 \"{}\"\n", xml.replace('\\', "/")),
        )
        .unwrap();
        let res = embed_resource::compile_for_everything(&rc, embed_resource::NONE);
        assert!(
            matches!(res, embed_resource::CompilationResult::Ok),
            "embed-resource failed: {res:?}"
        );
    }
}

import 'dart:ffi';
import 'package:win32/win32.dart';
import 'package:ffi/ffi.dart';

// win32 6.0 turned HWND/WPARAM/LPARAM into typed extension types over
// Pointer/int; the native window handle arrives here as a raw int from FFI
// (getAppWindow). These wrap the raw ints back into the typed parameters the
// win32 6 signatures require. (bitsdojo_window_windows vendored for #2821.)
HWND hwndOf(int h) => HWND(Pointer.fromAddress(h));
WPARAM wParamOf(int v) => WPARAM(v);
LPARAM lParamOf(int v) => LPARAM(v);

const WM_BDW_ACTION = 0x7FFE;

const BDW_SETWINDOWPOS = 1;
const BDW_SETWINDOWTEXT = 2;
const BDW_FORCECHILDREFRESH = 3;

class SWPParam extends Struct {
  @Int32()
  external int x, y, cx, cy, uFlags;
}

void setWindowPos(
    int hWnd, int hWndInsertAfter, int x, int y, int cx, int cy, int uFlags) {
  final param = calloc<SWPParam>();
  param.ref
    ..x = x
    ..y = y
    ..cx = cx
    ..cy = cy
    ..uFlags = uFlags;
  PostMessage(hwndOf(hWnd), WM_BDW_ACTION, wParamOf(BDW_SETWINDOWPOS),
      lParamOf(param.address));
}

class SWTParam extends Struct {
  external Pointer<Utf16> text;
}

void setWindowText(int hWnd, String text) {
  final param = calloc<SWTParam>();
  param.ref.text = text.toNativeUtf16();
  PostMessage(hwndOf(hWnd), WM_BDW_ACTION, wParamOf(BDW_SETWINDOWTEXT),
      lParamOf(param.address));
}

void forceChildRefresh(int hWnd) {
  PostMessage(hwndOf(hWnd), WM_BDW_ACTION, wParamOf(BDW_FORCECHILDREFRESH),
      lParamOf(0));
}

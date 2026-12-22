import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart' as material;
import 'package:flutter/scheduler.dart';
import 'package:flutter/services.dart';
import 'package:querya_desktop/core/motion/querya_motion.dart';
import 'package:querya_desktop/core/motion/querya_motion_context.dart';
import 'package:querya_desktop/core/motion/querya_spring.dart';
import 'package:querya_desktop/core/motion/querya_spring_controller.dart';
import 'package:querya_desktop/core/theme/querya_theme_scope.dart';
import 'package:querya_desktop/core/ui/querya_control_tokens.dart';
import 'package:querya_desktop/core/ui/querya_tooltip.dart';

/// A compact, keyboard-operable tab strip using Querya's motion and theme.
///
/// Selection uses a sliding pill indicator: spring when Full
/// ([QueryaSpring.springsEnabled]), duration-token cubic under Reduced (#493),
/// snap when Off / OS `disableAnimations`.
///
/// Spring/cubic ticks rebuild only the pill ([_TabStripIndicator]), not the tab row.
class QueryaTabStrip extends material.StatefulWidget {
  const QueryaTabStrip({
    super.key,
    required this.labels,
    required this.selectedIndex,
    required this.onSelected,
    this.onClose,
    this.onAdd,
    this.canClose,
    this.scrollController,
    this.dense = false,
    this.size,
  }) : assert(labels.length > 0);

  final List<String> labels;
  final int selectedIndex;
  final material.ValueChanged<int> onSelected;
  final material.ValueChanged<int>? onClose;
  final material.VoidCallback? onAdd;
  final bool Function(int index)? canClose;
  final material.ScrollController? scrollController;

  /// Width the strip needs to show every tab and the add button without
  /// scrolling: each tab at its widest (selected, with its close target) and
  /// the add button. Mirrors the metrics of the tabs below; a test keeps the
  /// two in step.
  static double naturalWidth(
    List<String> labels, {
    required bool closable,
    bool addButton = true,
  }) {
    var width = 0.0;
    for (var i = 0; i < labels.length; i++) {
      final text = material.TextPainter(
        text: material.TextSpan(
          text: labels[i],
          style: const material.TextStyle(
            fontSize: 14,
            height: 20 / 14,
            fontWeight: material.FontWeight.w600,
          ),
        ),
        textDirection: material.TextDirection.ltr,
        maxLines: 1,
      )..layout();
      // Border 2 + 2, side padding, the 2 px gap and 24 px close target, and 4 px
      // of slack: the measured strip is ~2 px per tab wider than the sum.
      width += text.width + 4 + 4 + (closable ? 10 + 2 + 24 + 5 : 24);
      if (i > 0) width += 6;
    }
    // 4 px gap and the add button: 16 px icon with 6 px padding.
    if (addButton) width += 4 + 28;
    return width;
  }

  /// Tighter strip for toolbars: the same as [QueryaControlSize.sm], as tall
  /// as a dense icon button instead of a full tab row.
  final bool dense;

  /// Control size (tab height). Without one: [QueryaControlSize.sm] when
  /// [dense], else the nearest [QueryaControlScope], else
  /// [QueryaControlSize.lg].
  final QueryaControlSize? size;

  @override
  material.State<QueryaTabStrip> createState() => QueryaTabStripState();
}

class QueryaTabStripState extends material.State<QueryaTabStrip>
    with material.TickerProviderStateMixin {
  late List<material.FocusNode> _focusNodes;
  late List<bool> _focused;

  /// The tab whose focus came from a click: it takes focus (so arrow keys
  /// work) but draws no ring until a key is pressed (#1438).
  int? _pointerFocusedIndex;
  late List<material.GlobalKey> _tabKeys;
  final material.GlobalKey _stripKey = material.GlobalKey();

  late final QueryaSpringController _indicatorLeft;
  late final QueryaSpringController _indicatorWidth;
  material.ScrollController? _internalScrollController;
  material.ScrollController get _effectiveScrollController =>
      widget.scrollController ??
      (_internalScrollController ??= material.ScrollController());

  var _indicatorReady = false;
  var _layoutScheduled = false;

  @material.visibleForTesting
  List<material.GlobalKey> get tabKeysForTesting => List.unmodifiable(_tabKeys);

  @material.visibleForTesting
  bool get indicatorReadyForTesting => _indicatorReady;

  @material.visibleForTesting
  material.ScrollController get scrollControllerForTesting =>
      _effectiveScrollController;

  @override
  void initState() {
    super.initState();
    _indicatorLeft = QueryaSpringController(vsync: this);
    _indicatorWidth = QueryaSpringController(vsync: this);
    if (widget.scrollController == null) {
      _internalScrollController = material.ScrollController();
    }
    _createFocusState();
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final springs = QueryaSpring.springsEnabled(context);
    _indicatorLeft.useSprings = springs;
    _indicatorWidth.useSprings = springs;

    // Reduced: animate with halved fast token; Off / disableAnimations → snap.
    Duration? cubic;
    if (!springs) {
      final d = context.motionDuration(QueryaMotion.fast);
      if (d > Duration.zero) cubic = d;
    }
    final curve = context.motionCurve(QueryaMotion.enter);
    _indicatorLeft.cubicDuration = cubic;
    _indicatorWidth.cubicDuration = cubic;
    _indicatorLeft.cubicCurve = curve;
    _indicatorWidth.cubicCurve = curve;
  }

  @override
  void didUpdateWidget(covariant QueryaTabStrip oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.scrollController != widget.scrollController) {
      if (oldWidget.scrollController == null && widget.scrollController != null) {
        _internalScrollController?.dispose();
        _internalScrollController = null;
      } else if (oldWidget.scrollController != null && widget.scrollController == null) {
        _internalScrollController = material.ScrollController();
      }
    }
    if (oldWidget.labels.length != widget.labels.length) {
      _syncTabState(oldWidget.labels.length, widget.labels.length);
    }
    if (oldWidget.selectedIndex != widget.selectedIndex ||
        oldWidget.labels.length != widget.labels.length ||
        !_listEquals(oldWidget.labels, widget.labels)) {
      _scheduleIndicatorSync();
    }
  }

  void _createFocusState() {
    _focusNodes = List.generate(
      widget.labels.length,
      (index) =>
          material.FocusNode(debugLabel: 'Querya tab ${widget.labels[index]}'),
    );
    _focused = List.filled(widget.labels.length, false, growable: true);
    _tabKeys = List.generate(widget.labels.length, (_) => material.GlobalKey());
  }

  void _syncTabState(int oldLength, int newLength) {
    if (newLength > oldLength) {
      for (var i = oldLength; i < newLength; i++) {
        _focusNodes.add(
          material.FocusNode(debugLabel: 'Querya tab ${widget.labels[i]}'),
        );
        _focused.add(false);
        _tabKeys.add(material.GlobalKey());
      }
    } else if (newLength < oldLength) {
      for (var i = newLength; i < oldLength; i++) {
        _focusNodes[i].dispose();
      }
      _focusNodes.removeRange(newLength, oldLength);
      _focused.removeRange(newLength, oldLength);
      _tabKeys.removeRange(newLength, oldLength);
    }
  }

  void _disposeFocusNodes() {
    for (final node in _focusNodes) {
      node.dispose();
    }
  }

  @override
  void dispose() {
    _indicatorLeft.dispose();
    _indicatorWidth.dispose();
    _disposeFocusNodes();
    _internalScrollController?.dispose();
    super.dispose();
  }

  void _selectAndFocus(int index) {
    widget.onSelected(index);
    _focusNodes[index].requestFocus();
  }

  bool _canCloseAt(int index) =>
      widget.onClose != null &&
      (widget.canClose == null || widget.canClose!(index));

  material.KeyEventResult _onKeyEvent(int index, KeyEvent event) {
    if (event is! KeyDownEvent) return material.KeyEventResult.ignored;
    if (_pointerFocusedIndex != null) {
      setState(() => _pointerFocusedIndex = null);
    }

    // Delete / Backspace close the focused tab, as the close button does.
    if (event.logicalKey == LogicalKeyboardKey.delete ||
        event.logicalKey == LogicalKeyboardKey.backspace) {
      if (!_canCloseAt(index)) return material.KeyEventResult.ignored;
      widget.onClose!(index);
      return material.KeyEventResult.handled;
    }

    final last = widget.labels.length - 1;
    final int? target = switch (event.logicalKey) {
      LogicalKeyboardKey.arrowLeft => index == 0 ? last : index - 1,
      LogicalKeyboardKey.arrowRight => index == last ? 0 : index + 1,
      LogicalKeyboardKey.home => 0,
      LogicalKeyboardKey.end => last,
      _ => null,
    };
    if (target == null) return material.KeyEventResult.ignored;
    _selectAndFocus(target);
    return material.KeyEventResult.handled;
  }

  void _scheduleIndicatorSync() {
    if (_layoutScheduled) return;
    _layoutScheduled = true;
    SchedulerBinding.instance.addPostFrameCallback((_) {
      _layoutScheduled = false;
      if (!mounted) return;
      _syncIndicator();
    });
  }

  void _syncIndicator() {
    final safeIndex = widget.selectedIndex.clamp(0, widget.labels.length - 1);
    final tabContext = _tabKeys[safeIndex].currentContext;
    final stripContext = _stripKey.currentContext;
    if (tabContext == null || stripContext == null) return;

    final tabBox = tabContext.findRenderObject();
    final stripBox = stripContext.findRenderObject();
    if (tabBox is! material.RenderBox || stripBox is! material.RenderBox) {
      return;
    }
    if (!tabBox.hasSize || !stripBox.hasSize) return;

    final offset =
        tabBox.localToGlobal(material.Offset.zero, ancestor: stripBox);
    final width = tabBox.size.width;

    if (!_indicatorReady) {
      _indicatorLeft.jumpTo(offset.dx);
      _indicatorWidth.jumpTo(width);
      setState(() => _indicatorReady = true);
    } else {
      _indicatorLeft.animateTo(offset.dx);
      _indicatorWidth.animateTo(width);
    }

    material.Scrollable.ensureVisible(
      tabContext,
      alignmentPolicy: material.ScrollPositionAlignmentPolicy.keepVisibleAtEnd,
      duration: context.motionDuration(QueryaMotion.fast),
      curve: context.motionCurve(QueryaMotion.enter),
    );
  }

  @override
  material.Widget build(material.BuildContext context) {
    final colors = context.colors;
    final controlSize = widget.size ??
        (widget.dense
            ? QueryaControlSize.sm
            : (QueryaControlScope.maybeOf(context) ?? QueryaControlSize.lg));
    final tabHeight = controlSize.scaledHeight(context);
    _scheduleIndicatorSync();

    final tabs = material.Row(
      mainAxisSize: material.MainAxisSize.min,
      children: [
        ...List.generate(widget.labels.length, (index) {
          final selected = widget.selectedIndex == index;
          final focused =
              _focused[index] && _pointerFocusedIndex != index;
          final label = widget.labels[index];
          final showClose = _canCloseAt(index);
          return material.Padding(
            padding: material.EdgeInsets.only(left: index == 0 ? 0 : 6),
            child: material.KeyedSubtree(
              key: _tabKeys[index],
              child: material.Focus(
                focusNode: _focusNodes[index],
                onFocusChange: (value) => setState(() {
                  _focused[index] = value;
                  if (!value && _pointerFocusedIndex == index) {
                    _pointerFocusedIndex = null;
                  }
                }),
                onKeyEvent: (_, event) => _onKeyEvent(index, event),
                child: material.Semantics(
                  button: true,
                  selected: selected,
                  label: label,
                  onTap: () => _selectAndFocus(index),
                  child: material.MouseRegion(
                      cursor: material.SystemMouseCursors.click,
                      child: material.GestureDetector(
                        excludeFromSemantics: true,
                        behavior: material.HitTestBehavior.opaque,
                        onTap: () {
                          _pointerFocusedIndex = index;
                          _selectAndFocus(index);
                        },
                        child: material.AnimatedContainer(
                          key: material.ValueKey('querya_tab_$label'),
                          duration: context.motionDuration(QueryaMotion.fast),
                          curve: context.motionCurve(QueryaMotion.enter),
                          // The tab is exactly as tall as its control size
                          // whatever the text scale, so a row of controls
                          // keeps one height (#1340); the row centres its
                          // content. The close target is 24 px (#1372), so
                          // its side padding is smaller.
                          height: tabHeight,
                          padding: showClose
                              ? const material.EdgeInsets.fromLTRB(10, 0, 5, 0)
                              : const material.EdgeInsets.symmetric(
                                  horizontal: 12,
                                ),
                          decoration: material.BoxDecoration(
                            color: material.Colors.transparent,
                            borderRadius:
                                material.BorderRadius.circular(QueryaControlMetrics.radius),
                            border: material.Border.all(
                              color: focused
                                  ? colors.ring
                                  : material.Colors.transparent,
                              width: 2,
                            ),
                          ),
                          child: material.Row(
                            mainAxisSize: material.MainAxisSize.min,
                            children: [
                              // The tab's own node carries the label.
                              material.ExcludeSemantics(
                                child: material.Text(
                                  label,
                                  style: material.TextStyle(
                                    fontSize: 14,
                                    height: 20 / 14,
                                    fontWeight: selected
                                        ? material.FontWeight.w600
                                        : material.FontWeight.w400,
                                    color: selected
                                        ? colors.foreground
                                        : colors.mutedForeground,
                                  ),
                                ),
                              ),
                              if (showClose) ...[
                                const material.SizedBox(width: 2),
                                material.Tooltip(
                                  message: 'Close $label tab',
                                  waitDuration: kQueryaTooltipWait,
                                  excludeFromSemantics: true,
                                  child: material.Semantics(
                                    container: true,
                                    button: true,
                                    label: 'Close $label tab',
                                    onTap: () => widget.onClose!(index),
                                    child: material.ExcludeSemantics(
                                      child: material.MouseRegion(
                                        cursor:
                                            material.SystemMouseCursors.click,
                                        child: material.GestureDetector(
                                          excludeFromSemantics: true,
                                          behavior:
                                              material.HitTestBehavior.opaque,
                                          onTap: () => widget.onClose!(index),
                                          child: material.SizedBox(
                                            key: material.ValueKey(
                                                'querya_tab_close_$label'),
                                            width: 24,
                                            height: 24,
                                            child: material.Center(
                                              child: material.Icon(
                                                material.Icons.close_rounded,
                                                size: 13,
                                                color: selected
                                                    ? colors.foreground
                                                    : colors.mutedForeground,
                                              ),
                                            ),
                                          ),
                                        ),
                                      ),
                                    ),
                                  ),
                                ),
                              ],
                            ],
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
          );
        }),
        if (widget.onAdd != null) ...[
          const material.SizedBox(width: 4),
          material.MouseRegion(
            cursor: material.SystemMouseCursors.click,
            child: material.GestureDetector(
              behavior: material.HitTestBehavior.opaque,
              onTap: widget.onAdd,
              child: material.Container(
                key: const material.ValueKey('querya_tab_add_button'),
                padding: const material.EdgeInsets.all(6),
                decoration: material.BoxDecoration(
                  borderRadius:
                                material.BorderRadius.circular(QueryaControlMetrics.radius),
                ),
                child: material.Icon(
                  material.Icons.add_rounded,
                  size: 16,
                  color: colors.mutedForeground,
                ),
              ),
            ),
          ),
        ],
      ],
    );

    final stripContent = material.KeyedSubtree(
      key: _stripKey,
      child: material.Stack(
        alignment: material.Alignment.centerLeft,
        children: [
          if (_indicatorReady)
            _TabStripIndicator(
              left: _indicatorLeft,
              width: _indicatorWidth,
              color: colors.background,
            ),
          tabs,
        ],
      ),
    );

    final scrollableStrip = material.Listener(
      onPointerSignal: (signal) {
        if (signal is PointerScrollEvent &&
            _effectiveScrollController.hasClients) {
          if (signal.scrollDelta.dy != 0 && signal.scrollDelta.dx == 0) {
            final target = (_effectiveScrollController.offset +
                    signal.scrollDelta.dy)
                .clamp(
              0.0,
              _effectiveScrollController.position.maxScrollExtent,
            );
            if (target != _effectiveScrollController.offset) {
              _effectiveScrollController.jumpTo(target);
            }
          }
        }
      },
      child: material.ScrollConfiguration(
        behavior:
            const material.ScrollBehavior().copyWith(scrollbars: false),
        child: material.SingleChildScrollView(
          controller: _effectiveScrollController,
          scrollDirection: material.Axis.horizontal,
          child: stripContent,
        ),
      ),
    );

    return material.LayoutBuilder(
      builder: (context, constraints) {
        if (constraints.hasBoundedWidth) {
          return scrollableStrip;
        }
        return material.IntrinsicWidth(
          child: scrollableStrip,
        );
      },
    );
  }
}

/// Sliding pill; listens to springs so the tab [Row] is not rebuilt per tick.
class _TabStripIndicator extends material.StatelessWidget {
  const _TabStripIndicator({
    required this.left,
    required this.width,
    required this.color,
  });

  final QueryaSpringController left;
  final QueryaSpringController width;
  final material.Color color;

  @override
  material.Widget build(material.BuildContext context) {
    return material.ListenableBuilder(
      listenable: material.Listenable.merge([left, width]),
      builder: (context, __) {
        final w = width.value;
        if (w <= 0) return const material.SizedBox.shrink();
        return material.Positioned(
          key: const material.ValueKey('querya_tab_indicator'),
          left: left.value,
          width: w,
          top: 0,
          bottom: 0,
          child: material.RepaintBoundary(
            child: material.IgnorePointer(
              child: material.DecoratedBox(
                decoration: material.BoxDecoration(
                  color: color,
                  borderRadius:
                                material.BorderRadius.circular(QueryaControlMetrics.radius),
                ),
              ),
            ),
          ),
        );
      },
    );
  }
}

bool _listEquals(List<String> a, List<String> b) {
  if (identical(a, b)) return true;
  if (a.length != b.length) return false;
  for (var i = 0; i < a.length; i++) {
    if (a[i] != b[i]) return false;
  }
  return true;
}

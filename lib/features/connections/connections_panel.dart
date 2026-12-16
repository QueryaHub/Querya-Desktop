import 'package:querya_desktop/core/util/log_ignored.dart';
import 'package:flutter/widgets.dart';
import 'dart:async' show Timer;

import 'package:flutter/material.dart' as material
    show
        Center,
        DecoratedBox,
        DecorationPosition,
        DragTarget,
        Draggable,
        Opacity,
        pointerDragAnchorStrategy,
        TextEditingValue,
        ValueListenableBuilder,
        BuildContext,
        Column,
        Container,
        BoxDecoration,
        Border,
        BorderSide,
        InkWell,
        Icon,
        Icons,
        IconData,
        Image,
        EdgeInsets,
        EdgeInsetsGeometry,
        BorderRadius,
        CrossAxisAlignment,
        MainAxisSize,
        MouseRegion,
        SystemMouseCursors,
        TextStyle,
        CustomScrollView,
        SliverFillRemaining,
        SliverPadding,
        SliverList,
        SliverChildBuilderDelegate,
        GestureDetector,
        HitTestBehavior,
        SizedBox,
        AnimatedRotation,
        Row,
        BoxFit,
        Text,
        TextOverflow,
        Expanded,
        Material,
        Semantics,
        StatelessWidget,
        Colors,
        Padding,
        Widget,
        ValueKey,
        FontWeight,
        VoidCallback,
        RepaintBoundary,
        ListView,
        ClampingScrollPhysics,
        CallbackShortcuts,
        SingleActivator,
        TextEditingController,
        FocusNode;
import 'package:flutter/services.dart'
    show Clipboard, ClipboardData, LogicalKeyboardKey;
import 'package:querya_desktop/core/actions/querya_schema_object.dart';
import 'package:querya_desktop/core/actions/querya_schema_object_cache.dart';
import 'package:querya_desktop/core/actions/querya_schema_object_loader.dart';
import 'package:querya_desktop/core/database/mongodb_service.dart';
import 'package:querya_desktop/core/database/mysql_service.dart';
import 'package:querya_desktop/core/database/postgres_service.dart';
import 'package:querya_desktop/core/database/redis_connection.dart';
import 'package:querya_desktop/core/database/redis_info.dart';
import 'package:querya_desktop/core/database/sqlite_service.dart';
import 'package:querya_desktop/core/extensions/extension_driver_catalog.dart';
import 'package:querya_desktop/core/extensions/extension_driver_session.dart';
import 'package:querya_desktop/core/extensions/local_extension_registry.dart';
import 'package:querya_desktop/features/connections/sdui_tree_builder.dart';
import 'package:querya_desktop/core/sdui/sdui_tree_schema.dart';
import 'package:querya_desktop/core/storage/connection_secrets_store.dart';
import 'package:querya_desktop/core/storage/folders_storage.dart';
import 'package:querya_desktop/core/storage/local_db.dart';
import 'package:querya_desktop/core/theme/querya_typography.dart';
import 'package:querya_desktop/core/theme/querya_ui_colors.dart';
import 'package:querya_desktop/core/ui/querya_icon_sizes.dart';
import 'package:querya_desktop/core/ui/querya_icons.dart';
import 'package:querya_desktop/core/ui/querya_tree_indent_guide.dart';
import 'package:querya_desktop/core/ui/querya_tree_tokens.dart';
import 'package:querya_desktop/features/connections/connection_creation_flow.dart';
import 'package:querya_desktop/features/connections/connection_databases_folder.dart';
import 'package:querya_desktop/features/connections/driver_icon.dart';
import 'package:querya_desktop/features/connections/querya_connection_tree_row.dart';
import 'package:querya_desktop/shared/report_error.dart';
import 'package:querya_desktop/shared/widgets/widgets.dart';
import 'package:querya_desktop/core/database/redis_service.dart';
import 'package:querya_desktop/app/app_shutdown.dart';

import 'package:querya_desktop/features/mongodb/mongo_database_dialog.dart';
import 'package:querya_desktop/features/postgresql/postgres_object_kind.dart';
import 'package:querya_desktop/features/mysql/mysql_object_kind.dart';
import 'new_folder_dialog.dart';

part 'connections_panel_sidebar.dart';
part 'connections_panel_redis.dart';
part 'connections_panel_mongo.dart';
part 'connections_panel_postgres_connection.dart';
part 'connections_panel_mysql.dart';
part 'connections_panel_pg_tree.dart';
part 'connections_panel_sqlite.dart';
part 'connections_panel_extension.dart';
part 'connections_panel_schema_tree.dart';

/// Opens the PostgreSQL SQL tab; optional tree fields seed the editor for the
/// row that was right-clicked (left-click is not required).
typedef OnPostgresOpenSqlWorkspace = void Function(
  ConnectionRow connection, {
  String? database,
  String? schema,
  String? name,
  PostgresObjectKind? kind,
});

/// Typical height of a compact tree row (object leaf / table name).
const double kConnectionTreeRowExtent = 28;

/// Build all rows inline when the list is short.
const int kConnectionTreeEagerThreshold = 24;

/// Max rows visible in a nested leaf viewport (virtualized via [ListView.builder]).
const int kConnectionTreeMaxVisibleRows = 14;

/// Builds connection-tree children without nested [shrinkWrap] layout passes.
///
/// - **No [itemExtent]** (databases, schemas, folder tiles): always a [Column]
///   so expand/collapse participates in the outer sidebar [CustomScrollView]
///   instead of nesting a second scroller (#724).
/// - **With [itemExtent]** and `itemCount > [eagerThreshold]`: a fixed-height
///   [ListView.builder] (SDUI-style — **not** shrink-wrapped) so only the
///   viewport (+ cacheExtent) leaf rows are built for large table lists.
material.Widget lazyConnectionTreeList({
  required material.BuildContext context,
  required int itemCount,
  required material.Widget Function(material.BuildContext context, int index)
      itemBuilder,
  double? itemExtent,
  int eagerThreshold = kConnectionTreeEagerThreshold,
  int maxVisibleRows = kConnectionTreeMaxVisibleRows,
  material.EdgeInsetsGeometry? padding,
}) {
  if (itemCount == 0) {
    return const material.SizedBox.shrink();
  }

  final rowExtent = itemExtent;
  if (rowExtent == null || itemCount <= eagerThreshold) {
    final pad = padding;
    final column = material.Column(
      mainAxisSize: material.MainAxisSize.min,
      crossAxisAlignment: material.CrossAxisAlignment.stretch,
      children: [
        for (var i = 0; i < itemCount; i++) itemBuilder(context, i),
      ],
    );
    if (pad == null) return column;
    return material.Padding(padding: pad, child: column);
  }

  return material.SizedBox(
    height: maxVisibleRows * rowExtent,
    child: material.ListView.builder(
      padding: padding ?? material.EdgeInsets.zero,
      physics: const material.ClampingScrollPhysics(),
      itemCount: itemCount,
      itemExtent: rowExtent,
      cacheExtent: rowExtent * 4,
      itemBuilder: itemBuilder,
    ),
  );
}

/// Pause after the last keystroke before a connections / tree filter is applied
/// (same order as the data grid filter bar).
const kTreeFilterDebounce = Duration(milliseconds: 150);

/// Applies a text filter only once the user pauses typing, so each keystroke
/// does not rebuild a whole tree subtree.
class FilterDebouncer {
  FilterDebouncer({this.delay = kTreeFilterDebounce});

  final Duration delay;
  Timer? _timer;

  /// Runs [action] after [delay]; a newer call replaces a pending one.
  void run(void Function() action) {
    _timer?.cancel();
    _timer = Timer(delay, action);
  }

  /// Drops a pending action (clear button, dispose).
  void cancel() => _timer?.cancel();
}

/// Compact inline search/filter input for an expanded tree object group (e.g. Tables, Views).
class TreeObjectFilterBar extends material.StatelessWidget {
  const TreeObjectFilterBar({
    super.key,
    required this.controller,
    required this.hintText,
    required this.onChanged,
    required this.onClear,
    required this.filteredCount,
    required this.totalCount,
  });

  final material.TextEditingController controller;
  final String hintText;
  final ValueChanged<String> onChanged;
  final VoidCallback onClear;
  final int filteredCount;
  final int totalCount;

  @override
  material.Widget build(material.BuildContext context) {
    final colors = context.colors;
    final isFiltered = controller.text.trim().isNotEmpty;

    return material.Padding(
      padding: const material.EdgeInsets.only(
        left: 26,
        right: 12,
        top: 3,
        bottom: 4,
      ),
      child: material.Container(
        height: 24,
        padding: const material.EdgeInsets.symmetric(horizontal: 6),
        decoration: material.BoxDecoration(
          color: colors.muted.withValues(alpha: 0.22),
          borderRadius: material.BorderRadius.circular(4),
          border: material.Border.all(
            color: isFiltered
                ? colors.primary.withValues(alpha: 0.5)
                : colors.border.withValues(alpha: 0.25),
            width: 1,
          ),
        ),
        child: material.Row(
          children: [
            material.Icon(
              material.Icons.search_rounded,
              size: 12,
              color: isFiltered
                ? colors.primary
                : colors.mutedForeground,
            ),
            const Gap(5),
            material.Expanded(
              child: QueryaTextField(
 framed: false,
                controller: controller,
                onChanged: onChanged,
                style: material.TextStyle(
                  fontSize: 11,
                  color: colors.foreground,
                ),
                placeholder: hintText,
              ),
            ),
            if (isFiltered) ...[
              material.Text(
                '$filteredCount/$totalCount',
                style: material.TextStyle(
                  fontSize: 10,
                  fontWeight: material.FontWeight.w600,
                  color: colors.primary,
                ),
              ),
              const Gap(4),
              material.GestureDetector(
                behavior: material.HitTestBehavior.opaque,
                onTap: onClear,
                child: material.Icon(
                  material.Icons.close_rounded,
                  size: 12,
                  color: colors.mutedForeground,
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

/// Inherited scope providing the active connection and object selection down the connections tree.
///
/// The [listenable] is obtained via [listenableOf] **without** registering an
/// InheritedWidget dependency. Leaves should use [_ConnectionsTreeSelectionBuilder]
/// so only rows whose selected slice changes call [State.setState].
class _ConnectionsTreeSelectionScope extends InheritedWidget {
  const _ConnectionsTreeSelectionScope({
    required this.listenable,
    required super.child,
  });

  final ValueNotifier<_ConnectionsTreeSelection> listenable;

  static ValueNotifier<_ConnectionsTreeSelection>? listenableOf(
    material.BuildContext context,
  ) {
    return context
        .getInheritedWidgetOfExactType<_ConnectionsTreeSelectionScope>()
        ?.listenable;
  }

  @override
  bool updateShouldNotify(_ConnectionsTreeSelectionScope oldWidget) {
    return listenable != oldWidget.listenable;
  }
}

@immutable
class _ConnectionsTreeSelection {
  const _ConnectionsTreeSelection({
    this.selectedConnectionId,
    this.selectedPostgresObject,
    this.selectedMysqlObject,
    this.selectedSqliteObject,
    this.selectedExtensionObject,
    this.selectedRedisDb,
    this.selectedMongoDb,
    this.selectedMongoCollection,
  });

  static const empty = _ConnectionsTreeSelection();

  final int? selectedConnectionId;
  final ({
    String database,
    String schema,
    String name,
    PostgresObjectKind kind
  })? selectedPostgresObject;
  final ({
    String database,
    String name,
    MysqlObjectKind kind
  })? selectedMysqlObject;
  final ({String name, SqliteObjectKind kind})? selectedSqliteObject;
  final ({String database, String name})? selectedExtensionObject;
  final int? selectedRedisDb;
  final String? selectedMongoDb;
  final String? selectedMongoCollection;

  @override
  bool operator ==(Object other) {
    if (identical(this, other)) return true;
    return other is _ConnectionsTreeSelection &&
        selectedConnectionId == other.selectedConnectionId &&
        selectedPostgresObject == other.selectedPostgresObject &&
        selectedMysqlObject == other.selectedMysqlObject &&
        selectedSqliteObject == other.selectedSqliteObject &&
        selectedExtensionObject == other.selectedExtensionObject &&
        selectedRedisDb == other.selectedRedisDb &&
        selectedMongoDb == other.selectedMongoDb &&
        selectedMongoCollection == other.selectedMongoCollection;
  }

  @override
  int get hashCode => Object.hash(
        selectedConnectionId,
        selectedPostgresObject,
        selectedMysqlObject,
        selectedSqliteObject,
        selectedExtensionObject,
        selectedRedisDb,
        selectedMongoDb,
        selectedMongoCollection,
      );
}

/// Rebuilds only when [select] yields a new value (`==`), avoiding full-tree
/// InheritedWidget fan-out on every selection change.
class _ConnectionsTreeSelectionBuilder<T> extends StatefulWidget {
  const _ConnectionsTreeSelectionBuilder({
    required this.select,
    required this.builder,
  });

  final T Function(_ConnectionsTreeSelection selection) select;
  final material.Widget Function(material.BuildContext context, T selected)
      builder;

  @override
  State<_ConnectionsTreeSelectionBuilder<T>> createState() =>
      _ConnectionsTreeSelectionBuilderState<T>();
}

class _ConnectionsTreeSelectionBuilderState<T>
    extends State<_ConnectionsTreeSelectionBuilder<T>> {
  ValueNotifier<_ConnectionsTreeSelection>? _listenable;
  late T _slice;
  var _hasSlice = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final next = _ConnectionsTreeSelectionScope.listenableOf(context);
    if (!identical(_listenable, next)) {
      _listenable?.removeListener(_onSelectionChanged);
      _listenable = next;
      _listenable?.addListener(_onSelectionChanged);
    }
    final computed = _compute();
    if (!_hasSlice) {
      _slice = computed;
      _hasSlice = true;
    } else if (computed != _slice) {
      setState(() => _slice = computed);
    }
  }

  @override
  void didUpdateWidget(covariant _ConnectionsTreeSelectionBuilder<T> oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.select != widget.select) {
      final next = _compute();
      if (next != _slice) {
        setState(() => _slice = next);
      }
    }
  }

  T _compute() {
    final value = _listenable?.value ?? _ConnectionsTreeSelection.empty;
    return widget.select(value);
  }

  void _onSelectionChanged() {
    final next = _compute();
    if (next != _slice) {
      setState(() => _slice = next);
    }
  }

  @override
  void dispose() {
    _listenable?.removeListener(_onSelectionChanged);
    super.dispose();
  }

  @override
  material.Widget build(material.BuildContext context) =>
      widget.builder(context, _slice);
}

/// Left panel: Browser tree (pgAdmin-style). Uses shadcn layout widgets.
class ConnectionsPanel extends StatefulWidget {
  const ConnectionsPanel({
    super.key,
    this.selectedConnectionId,
    this.selectedPostgresObject,
    this.selectedMysqlObject,
    this.selectedSqliteObject,
    this.selectedExtensionObject,
    this.selectedRedisDb,
    this.selectedMongoDb,
    this.selectedMongoCollection,
    this.onConnectionSelected,
    this.onRedisDatabaseSelected,
    this.onMongoDBDatabaseSelected,
    this.onMongoCollectionSelected,
    this.onPostgresObjectSelected,
    this.onPostgresOpenSqlWorkspace,
    this.onMysqlObjectSelected,
    this.onMysqlOpenSqlWorkspace,
    this.onSqliteObjectSelected,
    this.onSqliteOpenSqlWorkspace,
    this.onExtensionObjectSelected,
    this.onConnectionRemoved,

    /// When true, [initState] does not call [_loadData]. Widget tests that seed
    /// SQLite in setUp should call [ConnectionsPanelState.reloadConnectionsFromDb]
    /// inside [WidgetTester.runAsync] so only one load runs (avoids overlapping
    /// sqflite isolate futures clobbering state under FakeAsync).
    this.skipInitialDbLoadForTest = false,
  });

  /// Highlights the active connection row in the sidebar (workspace selection).
  final int? selectedConnectionId;

  /// Currently selected database objects (table, view, routine, db).
  final ({String database, String schema, String name, PostgresObjectKind kind})?
      selectedPostgresObject;
  final ({String database, String name, MysqlObjectKind kind})?
      selectedMysqlObject;
  final ({String name, SqliteObjectKind kind})? selectedSqliteObject;
  final ({String database, String name})? selectedExtensionObject;
  final int? selectedRedisDb;
  final String? selectedMongoDb;
  final String? selectedMongoCollection;

  /// Called when the user taps a connection tile.
  final void Function(ConnectionRow connection)? onConnectionSelected;

  /// Called when the user taps a Redis database node in the tree.
  final void Function(ConnectionRow connection, int database)?
      onRedisDatabaseSelected;

  /// Called when the user taps a MongoDB database node in the tree.
  final void Function(ConnectionRow connection, String database)?
      onMongoDBDatabaseSelected;

  /// Called when the user taps a MongoDB collection node in the tree.
  final void Function(
    ConnectionRow connection,
    String database,
    String collection,
  )? onMongoCollectionSelected;

  /// Called when the user taps a PostgreSQL table, view, function, or sequence.
  final void Function(
    ConnectionRow connection,
    String database,
    String schema,
    String name,
    PostgresObjectKind kind,
  )? onPostgresObjectSelected;

  /// Opens the PostgreSQL workspace home and switches to the SQL tab (e.g. from tree context menu).
  final OnPostgresOpenSqlWorkspace? onPostgresOpenSqlWorkspace;

  /// MySQL table or view selected in the tree.
  final void Function(
    ConnectionRow connection,
    String database,
    String name,
    MysqlObjectKind kind,
  )? onMysqlObjectSelected;

  /// Opens the MySQL workspace home and switches to the SQL tab.
  final void Function(ConnectionRow connection)? onMysqlOpenSqlWorkspace;

  /// SQLite table or view selected in the tree.
  final void Function(
    ConnectionRow connection,
    String name,
    SqliteObjectKind kind,
  )? onSqliteObjectSelected;

  /// Opens the SQLite workspace home and switches to the SQL tab.
  final void Function(ConnectionRow connection)? onSqliteOpenSqlWorkspace;

  /// Fires when a table/view node is clicked in an extension driver tree.
  final void Function(
    ConnectionRow connection,
    String database,
    String name,
  )? onExtensionObjectSelected;

  /// Called after a connection was removed, so the shell can leave its
  /// workspace if it was the open one.
  final void Function(int connectionId)? onConnectionRemoved;

  final bool skipInitialDbLoadForTest;

  @override
  State<ConnectionsPanel> createState() => ConnectionsPanelState();
}

class ConnectionsPanelState extends State<ConnectionsPanel> {
  List<String> _folders = [];
  List<ConnectionRow> _connections = [];
  Map<String, int> _folderIdByName = {};

  /// The connection being dragged, while a drag is in progress.
  int? _draggedId;

  @visibleForTesting
  int? get draggedConnectionIdForTesting => _draggedId;

  /// `id: folderId` of the connections the panel currently holds.
  @visibleForTesting
  Map<int, int?> get connectionFoldersForTesting => {
        for (final c in _connections)
          if (c.id != null) c.id!: c.folderId,
      };
  final Set<String> _expandedFolders = {};
  final Set<int> _expandedConnections = {};

  final _searchController = material.TextEditingController();
  final _searchFocusNode = material.FocusNode();
  String _searchQuery = '';
  final _searchDebouncer = FilterDebouncer();

  /// Ignores stale [setState] when multiple [_loadData] runs overlap (e.g. tests).
  int _loadDataGeneration = 0;

  late final ValueNotifier<_ConnectionsTreeSelection> _treeSelection;

  @override
  void initState() {
    super.initState();
    _treeSelection = ValueNotifier(_selectionFromWidget());
    if (!widget.skipInitialDbLoadForTest) {
      _loadData();
    }
  }

  @override
  void didUpdateWidget(covariant ConnectionsPanel oldWidget) {
    super.didUpdateWidget(oldWidget);
    final next = _selectionFromWidget();
    if (next != _treeSelection.value) {
      _treeSelection.value = next;
    }
  }

  @override
  void dispose() {
    _treeSelection.dispose();
    _searchDebouncer.cancel();
    _searchController.dispose();
    _searchFocusNode.dispose();
    super.dispose();
  }

  _ConnectionsTreeSelection _selectionFromWidget() {
    return _ConnectionsTreeSelection(
      selectedConnectionId: widget.selectedConnectionId,
      selectedPostgresObject: widget.selectedPostgresObject,
      selectedMysqlObject: widget.selectedMysqlObject,
      selectedSqliteObject: widget.selectedSqliteObject,
      selectedExtensionObject: widget.selectedExtensionObject,
      selectedRedisDb: widget.selectedRedisDb,
      selectedMongoDb: widget.selectedMongoDb,
      selectedMongoCollection: widget.selectedMongoCollection,
    );
  }

  /// For testing global search filtering.
  void setSearchQueryForTest(String query) {
    _searchDebouncer.cancel();
    _searchController.text = query;
    setState(() => _searchQuery = query);
  }

  /// Reloads folders and connections from [LocalDb] / [FoldersStorage].
  ///
  /// Widget tests should call this inside `WidgetTester.runAsync` so sqflite FFI
  /// futures complete outside the test's FakeAsync zone (otherwise [initState]'s
  /// [_loadData] may never reach [setState]).
  Future<void> reloadConnectionsFromDb() => _loadData();

  Future<void> _loadData() async {
    final gen = ++_loadDataGeneration;
    final folders = await FoldersStorage.instance.load();
    var connections = await LocalDb.instance.getConnections();
    // Remove stub connections (PostgreSQL/MySQL placeholders) from DB and from list
    for (final c in connections.where(_isStubConnection)) {
      if (c.id != null) await LocalDb.instance.removeConnection(c.id!);
    }
    connections = connections.where((c) => !_isStubConnection(c)).toList();
    final folderIdByName = <String, int>{};
    for (final name in folders) {
      final id = await LocalDb.instance.getFolderIdByName(name);
      if (id != null) folderIdByName[name] = id;
    }
    if (!mounted || gen != _loadDataGeneration) {
      return;
    }
    setState(() {
      final previousFolders = _folders.toSet();
      _folders = folders;
      _connections = connections;
      _folderIdByName = folderIdByName;
      for (final name in folders) {
        if (!previousFolders.contains(name)) {
          // First load (no folders in state yet): expand all — matches old UX.
          // Later, new folders stay collapsed so root connections stay visible
          // and the tree does not look like catalogs moved under the folder.
          if (previousFolders.isEmpty) {
            _expandedFolders.add(name);
          }
        }
      }
      _expandedFolders.removeWhere((n) => !folders.contains(n));
    });
  }

  static bool _isStubConnection(ConnectionRow c) {
    return c.type == 'mysql' && c.name == 'MySQL connection';
  }

  Future<void> _createFolder(BuildContext menuContext) async {
    final name = await showNewFolderDialog(menuContext);
    if (name == null || !mounted) return;
    await FoldersStorage.instance.add(name);
    // Reload, not only the names: the new folder needs its id in
    // [_folderIdByName] before its contents are looked up.
    if (mounted) await _loadData();
  }

  Future<void> _createConnection({
    int? folderId,
  }) async {
    final row = await promptCreateConnection(
      context,
      folderId: folderId,
    );
    if (row == null || !mounted) return;
    // Stored by the form already (#1758).
    await _loadData();
  }

  Future<void> _editConnection(ConnectionRow conn) async {
    final edited = await promptEditConnection(context, conn);
    if (edited == null || !mounted) return;
    try {
      final toSave = await mergeSecretsForConnectionUpdate(edited);
      await LocalDb.instance.updateConnection(toSave);
    } on SecretsStoreUnavailableException catch (e) {
      // Saving would write the secrets it could not read as empty ones.
      if (mounted) {
        reportError(
          context,
          e,
          where: 'ConnectionsPanel._editConnection',
          action: 'The connection was not saved',
        );
      }
      return;
    }
    await _loadData();
    if (!mounted) return;
    ConnectionRow? updated;
    for (final c in _connections) {
      if (c.id == conn.id) {
        updated = c;
        break;
      }
    }
    if (updated == null) return;
    final shouldReconnect = _expandedConnections.contains(conn.id) ||
        widget.selectedConnectionId == conn.id;
    if (shouldReconnect) {
      await reconnect(updated);
    }
    if (widget.selectedConnectionId == conn.id) {
      widget.onConnectionSelected?.call(updated);
    }
  }

  /// The "Move to folder" submenu of a connection: every other folder and,
  /// when the connection is in one, "No folder". Empty when there is nowhere to
  /// move it.
  List<QueryaMenuItem> _moveItems(ConnectionRow conn) {
    final colors = context.colors;
    final current = conn.folderId;
    final targets = <QueryaMenuItem>[
      for (final name in _folders)
        if (_folderIdByName[name] != current)
          QueryaMenuItem(
            leading: material.Icon(material.Icons.folder_outlined,
                size: 18, color: colors.mutedForeground),
            onPressed: (_) => _moveConnection(conn, _folderIdByName[name]),
            child: Text(name),
          ),
      if (current != null)
        QueryaMenuItem(
          leading: material.Icon(material.Icons.folder_off_outlined,
              size: 18, color: colors.mutedForeground),
          onPressed: (_) => _moveConnection(conn, null),
          child: const Text('No folder'),
        ),
    ];
    if (targets.isEmpty) return const [];
    return [
      QueryaMenuItem(
        leading: material.Icon(material.Icons.drive_file_move_outlined,
            size: 18, color: colors.mutedForeground),
        subMenu: targets,
        child: const Text('Move to folder'),
      ),
    ];
  }

  Future<void> _moveConnection(ConnectionRow conn, int? folderId) async {
    if (conn.id == null) return;
    await LocalDb.instance.setConnectionFolder(conn.id!, folderId);
    if (mounted) await _loadData();
  }

  Future<void> _closeSessionsOf(int id) async {
    await MongoService.instance.disconnectByConnectionId(id);
    await ExtensionDriverSession.instance.disconnect(id);
    SqliteService.instance.interruptAllModes(
      ConnectionRow(id: id, type: 'sqlite', name: '', createdAt: ''),
    );
  }

  /// Asks first: removing a connection deletes its saved settings and
  /// password and closes its sessions. The database itself is not touched.
  Future<void> _removeConnection(int id) async {
    String? name;
    for (final c in _connections) {
      if (c.id == id) {
        name = c.name;
        break;
      }
    }
    final confirmed = await QueryaConfirmDialog.show(
      context: context,
      title: 'Remove connection?',
      message: name == null || name.isEmpty
          ? 'The connection and its saved password are removed from Querya. '
              'The database itself is not changed.'
          : '"$name" and its saved password are removed from Querya. '
              'The database itself is not changed.',
      confirmLabel: 'Remove',
      isDestructive: true,
    );
    if (confirmed != true || !mounted) return;
    await _closeSessionsOf(id);
    await LocalDb.instance.removeConnection(id);
    widget.onConnectionRemoved?.call(id);
    await _loadData();
  }

  /// Removes the folder; its connections stay in the list without one.
  Future<void> _removeFolder(String name) async {
    await FoldersStorage.instance.remove(name);
    if (mounted) await _loadData();
  }

  void connect(int connectionId) {
    setState(() {
      _expandedConnections.add(connectionId);
    });
  }

  @visibleForTesting
  bool isConnectionExpanded(int id) => _expandedConnections.contains(id);

  Future<void> disconnect(ConnectionRow conn) async {
    final id = conn.id!;
    setState(() {
      _expandedConnections.remove(id);
    });
    if (conn.type == 'postgresql') {
      PostgresService.instance.interruptAllModes(conn,
          database: conn.databaseName ?? 'postgres');
    } else if (conn.type == 'mysql') {
      MysqlService.instance.interruptAllModes(conn,
          database: conn.databaseName ?? '');
    } else if (conn.type == 'sqlite') {
      SqliteService.instance.interruptAllModes(conn);
    } else if (conn.type == 'redis') {
      await RedisService.instance.disconnectByConnectionId(id);
    } else if (conn.type == 'mongodb') {
      await MongoService.instance.disconnectByConnectionId(id);
    }
    if (ExtensionDriverCatalog.isExtensionDriverConnection(conn)) {
      await ExtensionDriverSession.instance.disconnect(id);
    }
  }

  Future<void> disconnectAll() async {
    setState(() {
      _expandedConnections.clear();
    });
    await disconnectAllExternalServices();
  }

  Future<void> disconnectOthers(ConnectionRow keepConn) async {
    final keepId = keepConn.id!;
    setState(() {
      _expandedConnections.clear();
      _expandedConnections.add(keepId);
    });
    for (final conn in _connections) {
      if (conn.id == keepId) continue;
      await disconnect(conn);
    }
  }

  Future<void> reconnect(ConnectionRow conn) async {
    final id = conn.id!;
    await disconnect(conn);
    await Future<void>.delayed(const Duration(milliseconds: 50));
    if (mounted) {
      connect(id);
    }
  }

  /// A connection tile that can be dragged onto a folder (or onto the list
  /// itself to leave its folder).
  Widget _buildConnectionTile(ConnectionRow conn) {
    final tile = _connectionTileCore(conn);
    final id = conn.id;
    if (id == null) return tile;
    final colors = context.colors;
    return material.Draggable<int>(
      // Keyed by the connection: a row keeps its own expanded branches when
      // another connection is inserted above it (#1821).
      key: material.ValueKey('connection-$id'),
      data: id,
      maxSimultaneousDrags: 1,
      onDragStarted: () {
        if (mounted) setState(() => _draggedId = id);
      },
      onDragEnd: (_) {
        if (mounted) setState(() => _draggedId = null);
      },
      dragAnchorStrategy: material.pointerDragAnchorStrategy,
      feedback: material.Material(
        color: material.Colors.transparent,
        child: material.Container(
          padding:
              const material.EdgeInsets.symmetric(horizontal: 12, vertical: 8),
          decoration: material.BoxDecoration(
            color: colors.popover,
            borderRadius: material.BorderRadius.circular(8),
            border: material.Border.all(color: colors.primary),
          ),
          child: material.Row(
            mainAxisSize: material.MainAxisSize.min,
            children: [
              material.Icon(QueryaIcons.connectionIcon(conn.type),
                  size: 16, color: colors.primary),
              const material.SizedBox(width: 8),
              material.Text(conn.name,
                  style: material.TextStyle(
                      fontSize: 13, color: colors.foreground)),
            ],
          ),
        ),
      ),
      childWhenDragging: material.Opacity(opacity: 0.4, child: tile),
      child: tile,
    );
  }

  ConnectionRow? _connectionById(int id) {
    for (final c in _connections) {
      if (c.id == id) return c;
    }
    return null;
  }

  /// Whether dropping connection [id] on [folderName] (null: the list itself,
  /// meaning "no folder") would change anything.
  bool _acceptsDrop(int id, String? folderName) {
    final conn = _connectionById(id);
    if (conn == null) return false;
    final target = folderName == null ? null : _folderIdByName[folderName];
    if (folderName != null && target == null) return false;
    return conn.folderId != target;
  }

  Future<void> _dropConnection(int id, String? folderName) async {
    final conn = _connectionById(id);
    if (conn == null || !_acceptsDrop(id, folderName)) return;
    final target = folderName == null ? null : _folderIdByName[folderName];
    await _moveConnection(conn, target);
    if (folderName != null && mounted) {
      // Show what was dropped.
      setState(() => _expandedFolders.add(folderName));
    }
  }

  Widget _connectionTileCore(ConnectionRow conn) {
    final isSelected = widget.selectedConnectionId != null &&
        widget.selectedConnectionId == conn.id;
    final isExpanded = _expandedConnections.contains(conn.id);
    void handleExpandedChanged(bool expanded) {
      setState(() {
        if (expanded) {
          _expandedConnections.add(conn.id!);
        } else {
          _expandedConnections.remove(conn.id!);
        }
      });
    }

    if (conn.type == 'postgresql') {
      return _PostgresConnectionTile(
        connection: conn,
        isSelected: isSelected,
        icon: QueryaIcons.connectionIcon(conn.type),
        iconAsset: QueryaIcons.connectionAsset(conn.type),
        onRemove: () => _removeConnection(conn.id!),
        onEdit: () => _editConnection(conn),
        moveItems: _moveItems(conn),
        onTap: () => widget.onConnectionSelected?.call(conn),
        onPostgresObjectSelected: widget.onPostgresObjectSelected,
        onPostgresOpenSqlWorkspace: widget.onPostgresOpenSqlWorkspace,
        isExpanded: isExpanded,
        onExpandedChanged: handleExpandedChanged,
      );
    } else if (conn.type == 'mysql') {
      return _MysqlConnectionTile(
        connection: conn,
        isSelected: isSelected,
        icon: QueryaIcons.connectionIcon(conn.type),
        iconAsset: QueryaIcons.connectionAsset(conn.type),
        onRemove: () => _removeConnection(conn.id!),
        onEdit: () => _editConnection(conn),
        moveItems: _moveItems(conn),
        onTap: () => widget.onConnectionSelected?.call(conn),
        onMysqlObjectSelected: widget.onMysqlObjectSelected,
        onMysqlOpenSqlWorkspace: widget.onMysqlOpenSqlWorkspace,
        isExpanded: isExpanded,
        onExpandedChanged: handleExpandedChanged,
      );
    } else if (conn.type == 'redis') {
      return _RedisConnectionTile(
        connection: conn,
        isSelected: isSelected,
        icon: QueryaIcons.connectionIcon(conn.type),
        iconAsset: QueryaIcons.connectionAsset(conn.type),
        onRemove: () => _removeConnection(conn.id!),
        onEdit: () => _editConnection(conn),
        moveItems: _moveItems(conn),
        onTap: () => widget.onConnectionSelected?.call(conn),
        onDatabaseTap: (db) => widget.onRedisDatabaseSelected?.call(conn, db),
        isExpanded: isExpanded,
        onExpandedChanged: handleExpandedChanged,
      );
    } else if (conn.type == 'mongodb') {
      return _MongoConnectionTile(
        connection: conn,
        isSelected: isSelected,
        icon: QueryaIcons.connectionIcon(conn.type),
        iconAsset: QueryaIcons.connectionAsset(conn.type),
        onRemove: () => _removeConnection(conn.id!),
        onEdit: () => _editConnection(conn),
        moveItems: _moveItems(conn),
        onTap: () => widget.onConnectionSelected?.call(conn),
        onDatabaseTap: (db) => widget.onMongoDBDatabaseSelected?.call(conn, db),
        onCollectionTap: (db, col) =>
            widget.onMongoCollectionSelected?.call(conn, db, col),
        isExpanded: isExpanded,
        onExpandedChanged: handleExpandedChanged,
      );
    } else if (conn.type == 'sqlite') {
      return _SqliteConnectionTile(
        connection: conn,
        isSelected: isSelected,
        icon: QueryaIcons.connectionIcon(conn.type),
        iconAsset: QueryaIcons.connectionAsset(conn.type),
        onRemove: () => _removeConnection(conn.id!),
        onEdit: () => _editConnection(conn),
        moveItems: _moveItems(conn),
        onTap: () => widget.onConnectionSelected?.call(conn),
        onSqliteObjectSelected: widget.onSqliteObjectSelected,
        onSqliteOpenSqlWorkspace: widget.onSqliteOpenSqlWorkspace,
        isExpanded: isExpanded,
        onExpandedChanged: handleExpandedChanged,
      );
    } else if (ExtensionDriverCatalog.isExtensionDriverConnection(conn)) {
      return _ExtensionConnectionTile(
        connection: conn,
        isSelected: isSelected,
        icon: QueryaIcons.connectionIcon(conn.type),
        iconAsset: QueryaIcons.connectionAsset(conn.type),
        onRemove: () => _removeConnection(conn.id!),
        onEdit: () => _editConnection(conn),
        moveItems: _moveItems(conn),
        onTap: () => widget.onConnectionSelected?.call(conn),
        onObjectSelected: widget.onExtensionObjectSelected,
        isExpanded: isExpanded,
        onExpandedChanged: handleExpandedChanged,
      );
    }
    return _ConnectionTile(
      connection: conn,
      isSelected: isSelected,
      icon: QueryaIcons.connectionIcon(conn.type),
      iconAsset: QueryaIcons.connectionAsset(conn.type),
      onRemove: () => _removeConnection(conn.id!),
      onEdit: () => _editConnection(conn),
        moveItems: _moveItems(conn),
      onTap: () => widget.onConnectionSelected?.call(conn),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final q = _searchQuery.trim().toLowerCase();

    final filteredConnections = q.isEmpty
        ? _connections
        : _connections.where((c) {
            final nameMatch = c.name.toLowerCase().contains(q);
            final hostMatch =
                c.host != null && c.host!.toLowerCase().contains(q);
            final dbMatch = c.databaseName != null &&
                c.databaseName!.toLowerCase().contains(q);
            final typeMatch = c.type.toLowerCase().contains(q);
            return nameMatch || hostMatch || dbMatch || typeMatch;
          }).toList();

    final matchingFolderIds = filteredConnections
        .map((c) => c.folderId)
        .whereType<int>()
        .toSet();
    final filteredFolders = q.isEmpty
        ? _folders
        : _folders.where((f) {
            final nameMatch = f.toLowerCase().contains(q);
            final id = _folderIdByName[f];
            final hasConnections = id != null && matchingFolderIds.contains(id);
            return nameMatch || hasConnections;
          }).toList();

    // Connections without a folder
    final rootConnections =
        filteredConnections.where((c) => c.folderId == null).toList();
    final showEmptyState =
        filteredConnections.isEmpty && filteredFolders.isEmpty;
    final topLevelCount =
        filteredFolders.length + rootConnections.length + (showEmptyState ? 1 : 0);

    return _ConnectionsTreeSelectionScope(
      listenable: _treeSelection,
      child: material.CallbackShortcuts(
        bindings: {
          const material.SingleActivator(LogicalKeyboardKey.keyF, control: true):
              () => _searchFocusNode.requestFocus(),
          const material.SingleActivator(LogicalKeyboardKey.keyF, meta: true):
              () => _searchFocusNode.requestFocus(),
        },
        child: material.Container(
          decoration: material.BoxDecoration(
            color: colors.background,
            border: material.Border(
              right: material.BorderSide(
                color: colors.border.withValues(alpha: 0.28),
                width: 1,
              ),
            ),
          ),
          child: Column(
            crossAxisAlignment: material.CrossAxisAlignment.stretch,
            children: [
              material.Padding(
                key: const material.ValueKey('connections-servers-header'),
                padding: const material.EdgeInsets.fromLTRB(
                  20,
                  QueryaTreeTokens.serversHeaderTop,
                  16,
                  12,
                ),
                child: material.Row(
                  children: [
                    material.Expanded(
                      child: material.Text(
                        'SERVERS',
                        style: material.TextStyle(
                          fontFamily: QueryaTypography.mono,
                          fontSize: 11,
                          letterSpacing: 0.85,
                          fontWeight: material.FontWeight.w600,
                          color: colors.mutedForeground,
                        ),
                      ),
                    ),
                    if (_connections.isNotEmpty)
                      material.Container(
                        padding: const material.EdgeInsets.symmetric(
                          horizontal: 6,
                          vertical: 1,
                        ),
                        decoration: material.BoxDecoration(
                          color: colors.muted.withValues(alpha: 0.28),
                          borderRadius: material.BorderRadius.circular(8),
                        ),
                        child: material.Text(
                          q.isEmpty
                              ? '${_connections.length}'
                              : '${filteredConnections.length}/${_connections.length}',
                          style: material.TextStyle(
                            fontSize: 10,
                            fontWeight: material.FontWeight.w600,
                            color: colors.mutedForeground,
                          ),
                        ),
                      ),
                  ],
                ),
              ),
              material.Padding(
                padding: const material.EdgeInsets.fromLTRB(16, 0, 16, 10),
                child: material.Container(
                  height: 28,
                  padding: const material.EdgeInsets.symmetric(horizontal: 8),
                  decoration: material.BoxDecoration(
                    color: colors.muted.withValues(alpha: 0.22),
                    borderRadius: material.BorderRadius.circular(6),
                    border: material.Border.all(
                      color: q.isNotEmpty
                          ? colors.primary.withValues(alpha: 0.5)
                          : colors.border.withValues(alpha: 0.25),
                      width: 1,
                    ),
                  ),
                  child: material.Row(
                    children: [
                      // Driven by the text field itself, so it reacts to every
                      // keystroke while the list filter below is debounced.
                      material.ValueListenableBuilder<material.TextEditingValue>(
                        valueListenable: _searchController,
                        builder: (_, value, __) => material.Icon(
                          material.Icons.search_rounded,
                          size: 14,
                          color: value.text.trim().isNotEmpty
                              ? colors.primary
                              : colors.mutedForeground,
                        ),
                      ),
                      const Gap(6),
                      material.Expanded(
                        child: QueryaTextField(
 framed: false,
                          controller: _searchController,
                          focusNode: _searchFocusNode,
                          onChanged: (val) => _searchDebouncer.run(() {
                            if (mounted) setState(() => _searchQuery = val);
                          }),
                          style: material.TextStyle(
                            fontSize: 12,
                            color: colors.foreground,
                          ),
                          placeholder: 'Filter connections… (Ctrl+F)',
                        ),
                      ),
                      material.ValueListenableBuilder<material.TextEditingValue>(
                        valueListenable: _searchController,
                        builder: (_, value, __) =>
                            value.text.trim().isEmpty
                                ? const material.SizedBox.shrink()
                                : material.GestureDetector(
                                    behavior: material.HitTestBehavior.opaque,
                                    onTap: () {
                                      _searchDebouncer.cancel();
                                      _searchController.clear();
                                      setState(() => _searchQuery = '');
                                    },
                                    child: material.Icon(
                                      material.Icons.close_rounded,
                                      size: 14,
                                      color: colors.mutedForeground,
                                    ),
                                  ),
                      ),
                    ],
                  ),
                ),
              ),
              QueryaDivider(
                height: 1,
                color: colors.border.withValues(alpha: 0.22),
              ),
              // While a connection from a folder is dragged, a labelled place
              // to drop it: the empty part of the list works too, but nobody
              // would know.
              // A fixed slot: inserting and removing a child here would shift
              // the list below it, and rebuilding it drops the tile that is
              // being dragged (and the drag with it).
              _draggedId != null && _acceptsDrop(_draggedId!, null)
                  ? material.DragTarget<int>(
                  onWillAcceptWithDetails: (d) => _acceptsDrop(d.data, null),
                  onAcceptWithDetails: (d) => _dropConnection(d.data, null),
                  builder: (context, candidates, _) => material.Container(
                    key: const material.ValueKey('drop_out_of_folder'),
                    margin: const material.EdgeInsets.fromLTRB(12, 8, 12, 0),
                    padding: const material.EdgeInsets.symmetric(vertical: 10),
                    decoration: material.BoxDecoration(
                      color: colors.primary.withValues(
                          alpha: candidates.isEmpty ? 0.06 : 0.18),
                      borderRadius: material.BorderRadius.circular(8),
                      border: material.Border.all(
                        color: colors.primary
                            .withValues(alpha: candidates.isEmpty ? 0.4 : 1),
                        width: 1.5,
                      ),
                    ),
                    child: material.Center(
                      child: material.Text(
                        'Drop here to take it out of the folder',
                        style: material.TextStyle(
                          fontSize: 12,
                          color: colors.primary,
                        ),
                      ),
                    ),
                  ),
                )
                  : const material.SizedBox.shrink(),
              Expanded(
                child: material.RepaintBoundary(
                  child: material.DragTarget<int>(
                    onWillAcceptWithDetails: (d) => _acceptsDrop(d.data, null),
                    onAcceptWithDetails: (d) => _dropConnection(d.data, null),
                    builder: (context, candidates, _) => material.CustomScrollView(
                    slivers: [
                      material.SliverPadding(
                        padding: const material.EdgeInsets.symmetric(
                            horizontal: 12, vertical: 12),
                        sliver: material.SliverList(
                          delegate: material.SliverChildBuilderDelegate(
                            findChildIndexCallback: (key) {
                              if (key is! material.ValueKey<String>) return null;
                              final v = key.value;
                              final offset = showEmptyState ? 1 : 0;
                              if (v.startsWith('folder-')) {
                                final i = filteredFolders
                                    .indexOf(v.substring('folder-'.length));
                                return i < 0 ? null : i + offset;
                              }
                              if (v.startsWith('connection-')) {
                                final i = rootConnections.indexWhere(
                                    (c) => 'connection-${c.id}' == v);
                                return i < 0
                                    ? null
                                    : i + offset + filteredFolders.length;
                              }
                              return null;
                            },
                            (context, index) {
                              if (showEmptyState && index == 0) {
                                return material.Padding(
                                  padding: const material.EdgeInsets.only(top: 8),
                                  child: _EmptyState(
                                    message: q.isNotEmpty
                                        ? 'No connections match "$_searchQuery"'
                                        : 'No connections yet',
                                  ),
                                );
                              }
                              final folderOffset = showEmptyState ? 1 : 0;
                              final folderIndex = index - folderOffset;
                              if (folderIndex < filteredFolders.length) {
                                final name = filteredFolders[folderIndex];
                                return _FolderTile(
                                  key: material.ValueKey('folder-$name'),
                                  name: name,
                                  initiallyExpanded: q.isNotEmpty ||
                                      _expandedFolders.contains(name),
                                  onExpansionCommitted: (folderName, expanded) {
                                    if (expanded) {
                                      _expandedFolders.add(folderName);
                                    } else {
                                      _expandedFolders.remove(folderName);
                                    }
                                  },
                                  connections: connectionsInFolder(
                                    filteredConnections,
                                    _folderIdByName[name],
                                  ),
                                  onRemove: () => _removeFolder(name),
                                  acceptsDrop: (id) => _acceptsDrop(id, name),
                                  onDrop: (id) => _dropConnection(id, name),
                                  onNewConnection: (folderName) async {
                                    final folderId = await LocalDb.instance
                                        .getFolderIdByName(folderName);
                                    await _createConnection(folderId: folderId);
                                  },
                                  iconForType: QueryaIcons.connectionIcon,
                                  onRemoveConnection: _removeConnection,
                                  onConnectionTap: widget.onConnectionSelected,
                                  onRedisDatabaseTap:
                                      widget.onRedisDatabaseSelected,
                                  onMongoDBDatabaseTap:
                                      widget.onMongoDBDatabaseSelected,
                                  buildConnectionTile: _buildConnectionTile,
                                );
                              }
                              final connIndex =
                                  folderIndex - filteredFolders.length;
                              return _buildConnectionTile(
                                  rootConnections[connIndex]);
                            },
                            childCount: topLevelCount,
                          ),
                        ),
                      ),
                  material.SliverFillRemaining(
                    hasScrollBody: false,
                    child: QueryaContextMenu(
                      items: [
                        QueryaMenuItem(
                          leading: material.Icon(material.Icons.add_rounded,
                              size: 18,
                              color: colors.mutedForeground),
                          subMenu: [
                            QueryaMenuItem(
                              leading: material.Icon(
                                  material.Icons.settings_ethernet_rounded,
                                  size: 18,
                                  color: colors.mutedForeground),
                              onPressed: (menuContext) async {
                                await Future.delayed(
                                    const Duration(milliseconds: 100));
                                if (!mounted) return;
                                await _createConnection();
                              },
                              child: const Text('New Connection'),
                            ),
                            QueryaMenuItem(
                              leading: material.Icon(
                                  material.Icons.folder_rounded,
                                  size: 18,
                                  color: colors.mutedForeground),
                              onPressed: (menuContext) =>
                                  _createFolder(menuContext),
                              child: const Text('New Folder'),
                            ),
                          ],
                          child: const Text('Create'),
                        ),
                      ],
                      child: material.GestureDetector(
                        behavior: material.HitTestBehavior.opaque,
                        child: const material.SizedBox.expand(),
                      ),
                    ),
                  ),
                ],
              ),
                  ),
            ),
          ),
        ],
      ),
    ),
  ),
);
}
}

/// The connections that live in the folder with id [folderId]. A folder whose
/// id is not known yet holds none: matching `folderId == null` there listed
/// every top-level connection inside a freshly created folder.
@visibleForTesting
List<ConnectionRow> connectionsInFolder(
  List<ConnectionRow> connections,
  int? folderId,
) {
  if (folderId == null) return const [];
  return [
    for (final c in connections)
      if (c.folderId == folderId) c,
  ];
}

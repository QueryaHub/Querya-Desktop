part of 'package:querya_desktop/features/connections/connections_panel.dart';

// ─── Shared schema-tree building blocks (#1505) ──────────────────────────────
//
// The unified node/adapter abstraction: driver files (Postgres, MySQL,
// SQLite) supply metadata — group labels, icons, kinds, selection slices —
// and delegate chevron animation, lazy loading, expansion state, error
// retry, filter/pin handling, context menus and indent guides to the
// shared widgets below.

/// Animated expand/collapse chevron used as a tree row's `leading` widget.
class TreeExpandChevron extends StatelessWidget {
  const TreeExpandChevron({
    required this.expanded,
    this.size = QueryaIconSizes.treeExpand,
    super.key,
  });

  final bool expanded;
  final double size;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return material.AnimatedRotation(
      turns: expanded ? 0.25 : 0,
      duration: context.motionDuration(QueryaMotion.treeExpand),
      curve: context.motionCurve(QueryaMotion.treeExpandCurve),
      child: material.Icon(
        QueryaIcons.expandClosed,
        size: size,
        color: colors.mutedForeground,
      ),
    );
  }
}

/// Lazy-load bookkeeping shared by tree nodes (#1505): the loading flag and
/// error text behind spinners and retry banners, with a mounted guard.
mixin TreeLazyLoader<T extends StatefulWidget> on State<T> {
  bool treeLoading = false;
  String? treeError;

  void _setTree(VoidCallback apply) {
    if (mounted) setState(apply);
  }

  /// Marks the node loading, runs [body] — which fills its payload through
  /// the [apply] closure — and records failures for the retry banner.
  Future<void> runLazyLoad(
    Future<void> Function(void Function(VoidCallback apply) apply) body,
  ) async {
    if (!mounted) return;
    _setTree(() {
      treeLoading = true;
      treeError = null;
    });
    try {
      await body(_setTree);
    } catch (e) {
      treeError = e.toString();
    }
    _setTree(() => treeLoading = false);
  }
}

/// Shared "Databases (N)" folder + lazily built child rows for the network
/// SQL drivers (PostgreSQL / MySQL).
class SchemaTreeDatabasesFolder extends StatelessWidget {
  const SchemaTreeDatabasesFolder({
    super.key,
    required this.connection,
    required this.databases,
    required this.onRefreshDatabases,
    required this.itemBuilder,
    this.onOpenSql,
  });

  final ConnectionRow connection;
  final List<String> databases;
  final VoidCallback onRefreshDatabases;
  final Widget Function(String database) itemBuilder;
  final void Function(ConnectionRow connection)? onOpenSql;

  @override
  Widget build(BuildContext context) {
    final openSql = onOpenSql;
    return ConnectionDatabasesFolder(
      connection: connection,
      databaseCount: databases.length,
      onRefresh: onRefreshDatabases,
      onOpenSql: openSql == null ? null : () => openSql(connection),
      child: lazyConnectionTreeList(
        context: context,
        itemCount: databases.length,
        itemBuilder: (context, index) => itemBuilder(databases[index]),
      ),
    );
  }
}

/// Muted leaf-style "tool" row (Extensions, Foreign data, Indexes, Triggers,
/// Types, …) with a trailing chevron hint and a driver-supplied tap action.
class TreeToolRow extends StatelessWidget {
  const TreeToolRow({
    super.key,
    required this.connection,
    required this.label,
    required this.icon,
    this.onTap,
    this.onContextRefresh,
    this.onOpenSqlWorkspace,
  });

  final ConnectionRow connection;
  final String label;
  final material.IconData icon;
  final VoidCallback? onTap;
  final VoidCallback? onContextRefresh;
  final QueryaOpenSqlWorkspace? onOpenSqlWorkspace;

  @override
  Widget build(BuildContext context) {
    final muted = context.colors.mutedForeground;
    return QueryaTreeIndentGuide(
      depth: 1,
      padding: const material.EdgeInsets.only(top: 2, bottom: 2),
      child: QueryaConnectionTreeRow(
        label: label,
        icon: icon,
        iconSize: QueryaIconSizes.treeGroup,
        iconColor: muted,
        trailing: material.Icon(
          QueryaIcons.expandClosed,
          size: QueryaIconSizes.treeExpand,
          color: muted,
        ),
        textStyle: material.TextStyle(fontSize: 11, color: muted),
        onTap: onTap,
        connection: connection,
        onContextRefresh: onContextRefresh,
        onOpenSqlWorkspace: onOpenSqlWorkspace,
      ),
    );
  }
}

/// Collapsible object group ("Tables", "Views", …) shared by the Postgres,
/// MySQL and SQLite schema trees (#1505): header with counts, debounced
/// filter bar, pinned-first sorting, virtualized leaf list, and the group's
/// context menu (refresh, copy name, open in SQL).
class _TreeObjectGroupNode extends StatefulWidget {
  const _TreeObjectGroupNode({
    required this.connection,
    required this.label,
    required this.icon,
    required this.itemIcon,
    required this.items,
    required this.leafKeySegments,
    required this.selects,
    this.databaseName,
    this.schemaName,
    this.openSqlKind,
    this.onRefresh,
    this.onItemTap,
    this.onOpenSqlWorkspace,
  });

  final ConnectionRow connection;
  final String label;
  final material.IconData icon;
  final material.IconData itemIcon;
  final List<String> items;

  /// Leaf-row key segments, joined with the item name
  /// (e.g. `['pg', 'table', database, schema]`).
  final List<String> leafKeySegments;

  /// Whether [item] is this group's selected slice of the panel selection.
  final bool Function(_ConnectionsTreeSelection selection, String item) selects;

  final String? databaseName;
  final String? schemaName;
  final PostgresObjectKind? openSqlKind;
  final VoidCallback? onRefresh;
  final void Function(String itemName)? onItemTap;
  final QueryaOpenSqlWorkspace? onOpenSqlWorkspace;

  @override
  State<_TreeObjectGroupNode> createState() =>
      _TreeObjectGroupNodeState();
}

class _TreeObjectGroupNodeState extends State<_TreeObjectGroupNode> {
  bool _expanded = false;
  final _filterController = material.TextEditingController();
  final _filterDebouncer = FilterDebouncer();
  String _filter = '';
  final Set<String> _pinnedItems = {};

  @override
  void dispose() {
    _filterDebouncer.cancel();
    _filterController.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final w = widget;
    final query = _filter.trim().toLowerCase();
    final matching = query.isEmpty
        ? w.items
        : w.items.where((it) => it.toLowerCase().contains(query)).toList();
    final sorted = [
      ...matching.where((it) => _pinnedItems.contains(it)),
      ...matching.where((it) => !_pinnedItems.contains(it)),
    ];

    final showFilter = w.items.length >= 8 || _filter.isNotEmpty;

    return QueryaTreeIndentGuide(
      depth: 1,
      child: material.Column(
        crossAxisAlignment: material.CrossAxisAlignment.start,
        mainAxisSize: material.MainAxisSize.min,
        children: [
          QueryaConnectionTreeRow(
            label: _filter.isEmpty
                ? '${w.label} (${w.items.length})'
                : '${w.label} (${sorted.length}/${w.items.length})',
            leading: TreeExpandChevron(expanded: _expanded),
            icon: w.icon,
            iconSize: QueryaIconSizes.treeGroup,
            iconColor: colors.mutedForeground,
            textStyle: material.TextStyle(
              fontSize: 11,
              color: colors.mutedForeground,
            ),
            expanded: _expanded,
            onTap: () => setState(() => _expanded = !_expanded),
            connection: w.connection,
            onContextRefresh: w.onRefresh,
            onOpenSqlWorkspace: w.onOpenSqlWorkspace,
          ),
          QueryaAnimatedExpand(
            expanded: _expanded,
            estimatedChildCount: w.items.length,
            child: material.Column(
              crossAxisAlignment: material.CrossAxisAlignment.stretch,
              mainAxisSize: material.MainAxisSize.min,
              children: [
                if (showFilter)
                  TreeObjectFilterBar(
                    controller: _filterController,
                    hintText: 'Filter ${w.label.toLowerCase()}...',
                    onChanged: (val) => _filterDebouncer.run(() {
                      if (mounted) setState(() => _filter = val);
                    }),
                    onClear: () {
                      _filterDebouncer.cancel();
                      setState(() {
                        _filter = '';
                        _filterController.clear();
                      });
                    },
                    filteredCount: sorted.length,
                    totalCount: w.items.length,
                  ),
                if (sorted.isEmpty && w.items.isNotEmpty)
                  material.Padding(
                    padding: QueryaTreeTokens.emptyFilterPadding,
                    child: Text('No matching ${w.label.toLowerCase()}')
                        .muted()
                        .xSmall(),
                  )
                else
                  QueryaTreeIndentGuide(
                    depth: 1,
                    leading:
                        QueryaTreeTokens.leafList - QueryaTreeTokens.indent,
                    child: lazyConnectionTreeList(
                      context: context,
                      itemCount: sorted.length,
                      itemExtent: kConnectionTreeRowExtent,
                      itemBuilder: (context, index) {
                        final item = sorted[index];
                        final isPinned = _pinnedItems.contains(item);
                        return _ConnectionsTreeSelectionBuilder<bool>(
                          select: (sel) =>
                              sel.selectedConnectionId == w.connection.id &&
                              w.selects(sel, item),
                          builder: (context, isSelected) {
                            return QueryaConnectionTreeRow(
                              key: material.ValueKey(
                                [...w.leafKeySegments, item].join('-'),
                              ),
                              label: item,
                              isSelected: isSelected,
                              isPinned: isPinned,
                              onTogglePin: () {
                                setState(() {
                                  if (isPinned) {
                                    _pinnedItems.remove(item);
                                  } else {
                                    _pinnedItems.add(item);
                                  }
                                });
                              },
                              icon: w.itemIcon,
                              iconSize: QueryaIconSizes.treeLeaf,
                              iconColor: QueryaTreeTokens.leafIconColor(
                                colors.primary,
                              ),
                              textStyle: material.TextStyle(
                                fontSize: 11,
                                color: colors.foreground,
                              ),
                              verticalPadding: 2,
                              onTap: w.onItemTap != null
                                  ? () => w.onItemTap!(item)
                                  : null,
                              connection: w.connection,
                              onContextRefresh: w.onRefresh,
                              onOpenSqlWorkspace: w.onOpenSqlWorkspace,
                              openSqlDatabase: w.databaseName,
                              openSqlSchema: w.schemaName,
                              openSqlName: item,
                              openSqlKind: w.openSqlKind,
                            );
                          },
                        );
                      },
                    ),
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

/// Connection-tile icon: the driver asset when present, else the icon glyph.
Widget _connectionTileIcon(
  material.BuildContext context,
  material.IconData icon,
  String? iconAsset,
) {
  final colors = context.colors;
  final fallback = material.Icon(
    icon,
    size: QueryaIconSizes.sidebarConnectionIcon,
    color: colors.primary,
  );
  if (iconAsset == null) return fallback;
  return material.Image.asset(
    iconAsset,
    width: QueryaIconSizes.sidebarConnectionIcon,
    height: QueryaIconSizes.sidebarConnectionIcon,
    cacheWidth: (QueryaIconSizes.sidebarConnectionIcon *
            MediaQuery.devicePixelRatioOf(context))
        .toInt(),
    cacheHeight: (QueryaIconSizes.sidebarConnectionIcon *
            MediaQuery.devicePixelRatioOf(context))
        .toInt(),
    fit: material.BoxFit.contain,
    errorBuilder: (_, __, ___) => fallback,
  );
}

/// Shared connection-tile shell for the network SQL drivers (PostgreSQL /
/// MySQL, #1505): context menu (refresh, open in SQL, edit, move, remove),
/// expand chevron, and the lazily loaded databases folder.
class SqlConnectionTile extends StatefulWidget {
  const SqlConnectionTile({
    super.key,
    required this.connection,
    required this.icon,
    required this.iconAsset,
    required this.onRemove,
    required this.onEdit,
    required this.loadDatabases,
    required this.buildDatabases,
    this.isSelected = false,
    this.moveItems = const [],
    this.onTap,
    this.openSql,
    this.isExpanded = false,
    this.onExpandedChanged,
    this.refreshLabel = 'Refresh databases',
  });

  final ConnectionRow connection;
  final material.IconData icon;
  final String? iconAsset;
  final VoidCallback onRemove;
  final VoidCallback onEdit;

  /// Acquires a read-only session and lists the databases (driver closure).
  final Future<List<String>> Function() loadDatabases;

  /// Builds the expanded folder content for [databases].
  final Widget Function(
    ConnectionRow connection,
    List<String> databases,
    VoidCallback refreshDatabases,
  ) buildDatabases;

  final bool isSelected;

  /// "Move to folder" menu entries; empty when there is nowhere to move.
  final List<QueryaMenuItem> moveItems;
  final VoidCallback? onTap;

  /// Optional "Open in SQL" context action (MySQL / SQLite).
  final void Function(ConnectionRow connection)? openSql;
  final bool isExpanded;
  final ValueChanged<bool>? onExpandedChanged;
  final String refreshLabel;

  @override
  State<SqlConnectionTile> createState() => SqlConnectionTileState();
}

class SqlConnectionTileState extends State<SqlConnectionTile>
    with TreeLazyLoader<SqlConnectionTile> {
  bool get _expanded => widget.isExpanded;
  List<String> _databases = [];

  @override
  void initState() {
    super.initState();
    if (widget.isExpanded) {
      _loadDatabases();
    }
  }

  @override
  void didUpdateWidget(SqlConnectionTile oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.isExpanded && !oldWidget.isExpanded) {
      if (_databases.isEmpty && !treeLoading) {
        _loadDatabases();
      }
    } else if (!widget.isExpanded && oldWidget.isExpanded) {
      setState(() {
        _databases = [];
        treeLoading = false;
        treeError = null;
      });
    }
  }

  void _toggle() {
    widget.onExpandedChanged?.call(!_expanded);
  }

  Future<void> _loadDatabases() => runLazyLoad((apply) async {
        final dbs = await widget.loadDatabases();
        apply(() => _databases = dbs);
      });

  void _refreshDatabases() {
    setState(() => _databases = []);
    _loadDatabases();
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;

    return QueryaContextMenu(
      items: [
        QueryaMenuItem(
          leading: material.Icon(
            material.Icons.refresh_rounded,
            size: 18,
            color: colors.mutedForeground,
          ),
          onPressed: (_) => _refreshDatabases(),
          child: Text(widget.refreshLabel),
        ),
        if (widget.openSql != null)
          QueryaMenuItem(
            leading: material.Icon(
              material.Icons.terminal_rounded,
              size: 18,
              color: colors.mutedForeground,
            ),
            onPressed: (_) => widget.openSql!(widget.connection),
            child: const Text('Open in SQL'),
          ),
        QueryaMenuItem(
          leading: material.Icon(
            material.Icons.edit_outlined,
            size: 18,
            color: colors.mutedForeground,
          ),
          onPressed: (_) => widget.onEdit(),
          child: const Text('Edit connection…'),
        ),
        ...widget.moveItems,
        QueryaMenuItem(
          leading: material.Icon(
            material.Icons.delete_outline_rounded,
            size: 18,
            color: colors.destructive,
          ),
          onPressed: (_) => widget.onRemove(),
          child: Text(
            'Remove connection',
            style: material.TextStyle(color: colors.destructive),
          ),
        ),
      ],
      child: material.Padding(
        padding: const material.EdgeInsets.only(bottom: 2),
        child: material.Column(
          crossAxisAlignment: material.CrossAxisAlignment.start,
          mainAxisSize: material.MainAxisSize.min,
          children: [
            material.Row(
              children: [
                material.MouseRegion(
                  cursor: material.SystemMouseCursors.click,
                  child: material.Semantics(
                    button: true,
                    expanded: _expanded,
                    child: material.InkWell(
                      onTap: _toggle,
                      borderRadius: material.BorderRadius.circular(4),
                      child: material.Padding(
                        padding: const material.EdgeInsets.all(2),
                        child: TreeExpandChevron(
                          expanded: _expanded,
                          size: QueryaIconSizes.sidebarExpand,
                        ),
                      ),
                    ),
                  ),
                ),
                material.Expanded(
                  child: _sidebarConnectionShell(
                    context: context,
                    isSelected: widget.isSelected,
                    onTap: widget.onTap,
                    child: material.Padding(
                      padding: const material.EdgeInsets.symmetric(
                        horizontal: 4,
                        vertical: 6,
                      ),
                      child: material.Row(
                        children: [
                          _connectionTileIcon(
                            context,
                            widget.icon,
                            widget.iconAsset,
                          ),
                          const Gap(8),
                          material.Expanded(
                            child: material.Column(
                              crossAxisAlignment:
                                  material.CrossAxisAlignment.start,
                              mainAxisSize: material.MainAxisSize.min,
                              children: [
                                material.Text(
                                  widget.connection.name,
                                  overflow: material.TextOverflow.ellipsis,
                                  maxLines: 1,
                                  style: material.TextStyle(
                                    fontSize: 13,
                                    color: colors.foreground,
                                  ),
                                ),
                                if (widget.connection.host != null)
                                  material.Text(
                                    '${widget.connection.host}:${widget.connection.port ?? ''}',
                                    overflow: material.TextOverflow.ellipsis,
                                    maxLines: 1,
                                    style: material.TextStyle(
                                      fontSize: 11,
                                      color: colors.mutedForeground,
                                    ),
                                  ),
                              ],
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
              ],
            ),
            QueryaAnimatedExpand(
              expanded: _expanded,
              estimatedChildCount: _databases.length,
              child: material.Column(
                mainAxisSize: material.MainAxisSize.min,
                crossAxisAlignment: material.CrossAxisAlignment.stretch,
                children: [
                  if (treeLoading) const ConnectionTreeLoadingRow.connection(),
                  if (treeError != null)
                    TreeLoadError(
                      title: 'Could not load databases',
                      message: treeError!,
                      padding: QueryaTreeTokens.errorPaddingConnection,
                      onRetry: _loadDatabases,
                    ),
                  if (_databases.isNotEmpty)
                    widget.buildDatabases(
                      widget.connection,
                      _databases,
                      _refreshDatabases,
                    ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

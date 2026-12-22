part of 'package:querya_desktop/features/connections/connections_panel.dart';

enum SqliteObjectKind {
  table,
  view,
}

class _SqliteConnectionTile extends StatefulWidget {
  const _SqliteConnectionTile({
    required this.connection,
    this.isSelected = false,
    required this.icon,
    this.iconAsset,
    required this.onRemove,
    required this.onEdit,
    this.moveItems = const [],
    this.onTap,
    this.onSqliteObjectSelected,
    this.onSqliteOpenSqlWorkspace,
    this.isExpanded = false,
    this.onExpandedChanged,
  });

  final ConnectionRow connection;
  final bool isSelected;
  final material.IconData icon;
  final String? iconAsset;
  final VoidCallback onRemove;
  final VoidCallback onEdit;

  /// "Move to folder" menu entries; empty when there is nowhere to move.
  final List<QueryaMenuItem> moveItems;
  final VoidCallback? onTap;
  final void Function(
    ConnectionRow connection,
    String name,
    SqliteObjectKind kind,
  )? onSqliteObjectSelected;
  final void Function(ConnectionRow connection)? onSqliteOpenSqlWorkspace;
  final bool isExpanded;
  final ValueChanged<bool>? onExpandedChanged;

  @override
  State<_SqliteConnectionTile> createState() => _SqliteConnectionTileState();
}

class _SqliteConnectionTileState extends State<_SqliteConnectionTile> {
  bool get _expanded => widget.isExpanded;
  bool _loading = false;
  String? _error;
  List<String> _tables = [];
  List<String> _views = [];

  @override
  void initState() {
    super.initState();
    if (widget.isExpanded) {
      _loadTables();
    }
  }

  @override
  void didUpdateWidget(_SqliteConnectionTile oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.isExpanded && !oldWidget.isExpanded) {
      if (_tables.isEmpty && _views.isEmpty && !_loading) {
        _loadTables();
      }
    } else if (!widget.isExpanded && oldWidget.isExpanded) {
      setState(() {
        _tables = [];
        _views = [];
        _loading = false;
        _error = null;
      });
    }
  }

  void _toggle() {
    widget.onExpandedChanged?.call(!widget.isExpanded);
  }

  Future<void> _loadTables() async {
    if (!mounted) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    SqliteLease? lease;
    try {
      lease = await SqliteService.instance.acquire(
        widget.connection,
        mode: SqliteSessionMode.readOnly,
      );
      final tables = await lease.connection.listTables();
      final views = await lease.connection.listViews();
      if (!mounted) return;
      setState(() {
        _tables = tables;
        _views = views;
        _loading = false;
      });
      final cacheId = widget.connection.id;
      if (cacheId != null) {
        QueryaSchemaObjectCache.instance.merge(
          cacheId,
          QueryaSchemaObjectCache.scopeSqlite(),
          [
            for (final name in tables)
              QueryaSchemaObject.sqlite(
                name: name,
                kind: QueryaSchemaObjectKind.table,
              ),
            for (final name in views)
              QueryaSchemaObject.sqlite(
                name: name,
                kind: QueryaSchemaObjectKind.view,
              ),
          ],
        );
      }
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e.toString();
        _loading = false;
      });
    } finally {
      lease?.release();
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final iconWidget = widget.iconAsset != null
        ? material.Image.asset(
            widget.iconAsset!,
            width: QueryaIconSizes.sidebarConnectionIcon,
            height: QueryaIconSizes.sidebarConnectionIcon,
            cacheWidth: (QueryaIconSizes.sidebarConnectionIcon * MediaQuery.devicePixelRatioOf(context)).toInt(),
            cacheHeight: (QueryaIconSizes.sidebarConnectionIcon * MediaQuery.devicePixelRatioOf(context)).toInt(),
            fit: material.BoxFit.contain,
            errorBuilder: (_, __, ___) => material.Icon(
              widget.icon,
              size: QueryaIconSizes.sidebarConnectionIcon,
              color: colors.primary,
            ),
          )
        : material.Icon(widget.icon,
            size: QueryaIconSizes.sidebarConnectionIcon,
            color: colors.primary);

    return QueryaContextMenu(
      items: [
        QueryaMenuItem(
          leading: material.Icon(material.Icons.refresh_rounded,
              size: 18, color: colors.mutedForeground),
          onPressed: (_) {
            setState(() {
              _tables = [];
              _views = [];
            });
            _loadTables();
          },
          child: const Text('Refresh database'),
        ),
        if (widget.onSqliteOpenSqlWorkspace != null)
          QueryaMenuItem(
            leading: material.Icon(material.Icons.terminal_rounded,
                size: 18, color: colors.mutedForeground),
            onPressed: (_) =>
                widget.onSqliteOpenSqlWorkspace!(widget.connection),
            child: const Text('Open in SQL'),
          ),
        QueryaMenuItem(
          leading: material.Icon(material.Icons.edit_outlined,
              size: 18, color: colors.mutedForeground),
          onPressed: (_) => widget.onEdit(),
          child: const Text('Edit connection…'),
        ),
        ...widget.moveItems,
        QueryaMenuItem(
          leading: material.Icon(material.Icons.delete_outline_rounded,
              size: 18, color: colors.destructive),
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
                          horizontal: 4, vertical: 6),
                      child: material.Row(
                        children: [
                          iconWidget,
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
                                if ((widget.connection.host ??
                                        widget.connection.databaseName) !=
                                    null)
                                  material.Text(
                                    widget.connection.host ??
                                        widget.connection.databaseName!,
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
              estimatedChildCount: _tables.length + _views.length,
              child: material.Column(
                mainAxisSize: material.MainAxisSize.min,
                crossAxisAlignment: material.CrossAxisAlignment.stretch,
                children: [
                  if (_loading)
                    const ConnectionTreeLoadingRow.connection(),
                  if (_error != null)
                    TreeLoadError(
                      title: 'Could not load objects',
                      message: _error!,
                      padding: QueryaTreeTokens.errorPaddingConnection,
                      onRetry: _loadTables,
                    ),
                  if (!_loading && _error == null) ...[
                    for (final group in [
                      ('Tables', QueryaIcons.tableGroup,
                          QueryaIcons.tableLeaf, SqliteObjectKind.table,
                          _tables),
                      ('Views', QueryaIcons.viewGroup, QueryaIcons.viewLeaf,
                          SqliteObjectKind.view, _views),
                    ].where((g) => g.$5.isNotEmpty))
                      material.Padding(
                        padding: const material.EdgeInsets.only(bottom: 2),
                        child: _TreeObjectGroupNode(
                          connection: widget.connection,
                          label: group.$1,
                          icon: group.$2,
                          itemIcon: group.$3,
                          items: group.$5,
                          leafKeySegments: ['sqlite', group.$4.name],
                          onRefresh: _loadTables,
                          onOpenSqlWorkspace:
                              widget.onSqliteOpenSqlWorkspace == null
                              ? null
                              : (conn, {database, schema, name, kind}) =>
                                  widget.onSqliteOpenSqlWorkspace!(conn),
                          selects: (sel, item) =>
                              sel.selectedSqliteObject?.name == item &&
                              sel.selectedSqliteObject?.kind == group.$4,
                          onItemTap: widget.onSqliteObjectSelected == null
                              ? null
                              : (name) => widget.onSqliteObjectSelected!(
                                    widget.connection,
                                    name,
                                    group.$4,
                                  ),
                        ),
                      ),
                    if (_tables.isEmpty && _views.isEmpty)
                      material.Padding(
                        padding: const material.EdgeInsets.only(
                            left: 12, top: 4, bottom: 4),
                        child: const Text('Database is empty')
                            .muted()
                            .xSmall(),
                      ),
                  ],
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

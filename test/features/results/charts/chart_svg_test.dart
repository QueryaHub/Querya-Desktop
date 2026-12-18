import 'package:flutter_test/flutter_test.dart';
import 'package:querya_desktop/features/results/charts/chart_data.dart';
import 'package:querya_desktop/features/results/charts/chart_svg.dart';

void main() {
  const colors = ChartSvgColors(
    background: '#101010',
    text: '#aaaaaa',
    grid: '#333333',
    series: ['#ff0000', '#00ff00'],
  );
  const points = [
    ChartPoint('a', 1),
    ChartPoint('b', 3),
    ChartPoint('c', 2),
  ];

  String build(QuickChartType t,
          [List<ChartPoint> p = points, String? title]) =>
      ChartSvg.build(points: p, type: t, colors: colors, title: title);

  test('hex drops alpha and pads', () {
    expect(ChartSvgColors.hex(0xFF0A0B0C), '#0a0b0c');
    expect(ChartSvgColors.hex(0xFF000001), '#000001');
  });

  test('bar chart draws one rect per point plus the background', () {
    final svg = build(QuickChartType.bar);
    expect(svg, startsWith('<?xml'));
    expect(svg, contains('xmlns="http://www.w3.org/2000/svg"'));
    expect('<rect '.allMatches(svg).length, 1 + points.length);
    expect(svg, contains('fill="#101010"'));
    expect(svg, contains('fill="#ff0000"'));
    expect(svg, contains('<title>b: 3</title>'));
    expect(svg.trimRight(), endsWith('</svg>'));
  });

  test('line chart draws a polyline and a dot per point', () {
    final svg = build(QuickChartType.line);
    expect(svg, contains('<polyline'));
    expect('<circle '.allMatches(svg).length, points.length);
    expect(svg, isNot(contains('<path')));
  });

  test('pie chart draws a slice per point and a percentage legend', () {
    final svg = build(QuickChartType.pie);
    expect('<path '.allMatches(svg).length, points.length);
    expect(svg, contains('a (16.7%)'));
    expect(svg, contains('b (50.0%)'));
  });

  test('a single slice is a full circle', () {
    final svg = build(QuickChartType.pie, const [ChartPoint('only', 5)]);
    expect(svg, contains('<circle'));
    expect(svg, isNot(contains('<path')));
  });

  test('labels and title are XML-escaped', () {
    final svg = build(
      QuickChartType.bar,
      const [ChartPoint('<a&"b">', 1)],
      'x<y',
    );
    expect(svg, contains('&lt;a&amp;&quot;b&quot;&gt;'));
    expect(svg, contains('<title>x&lt;y</title>'));
    expect(svg, isNot(contains('<a&')));
  });

  test('negative values hang below the zero line', () {
    final svg = build(QuickChartType.bar, const [
      ChartPoint('up', 2),
      ChartPoint('down', -2),
    ]);
    expect(svg, contains('<title>down: -2</title>'));
    expect('<rect '.allMatches(svg).length, 3);
  });

  test('empty data still yields a valid document', () {
    final svg = build(QuickChartType.bar, const []);
    expect('<rect '.allMatches(svg).length, 1);
    expect(svg.trimRight(), endsWith('</svg>'));
  });

  test('all-equal values do not divide by zero', () {
    final svg = build(QuickChartType.line, const [
      ChartPoint('a', 0),
      ChartPoint('b', 0),
    ]);
    expect(svg, isNot(contains('NaN')));
    expect(svg, isNot(contains('Infinity')));
  });

  test('axis ticks and tooltips use the screen formatting', () {
    final svg = build(QuickChartType.bar, const [
      ChartPoint('a', 1500000),
      ChartPoint('b', 3000000),
    ]);
    expect(svg, contains('>3M</text>'));
    expect(svg, contains('<title>a: 1,500,000</title>'));
    expect(svg, isNot(contains('3000000')));
  });

  test('count data ticks at whole steps, not fractions', () {
    final svg = build(QuickChartType.bar, const [
      ChartPoint('a', 1),
      ChartPoint('b', 0),
      ChartPoint('c', 1),
    ]);
    expect(svg, contains('>1</text>'));
    expect(svg, contains('>0</text>'));
    for (final frac in ['0.2', '0.4', '0.6', '0.8']) {
      expect(svg, isNot(contains('>$frac</text>')), reason: 'no $frac tick');
    }
  });

  test('fractional aggregates keep fractional ticks', () {
    final svg = build(QuickChartType.line, const [
      ChartPoint('a', 0.5),
      ChartPoint('b', 1.5),
      ChartPoint('c', 1),
    ]);
    expect(svg, contains('0.3'));
  });

  test('the axes carry their names when given', () {
    final svg = ChartSvg.build(
      points: points,
      type: QuickChartType.bar,
      colors: colors,
      xName: 'title',
      yName: 'price',
    );
    expect(svg, contains('>title</text>'));
    expect(svg, contains('rotate(-90 '));
    expect(svg, contains('>price</text>'));
  });

  test('labels that do not fit side by side are turned, not overlapped', () {
    final svg = build(QuickChartType.bar, [
      for (var i = 0; i < 10; i++)
        ChartPoint('Noise-Cancelling-Studio-Headphones-$i', i + 1),
    ]);
    expect(svg, contains('rotate(-45 '));
    // Every point keeps its label, cut with an ellipsis.
    expect('rotate(-45 '.allMatches(svg).length, 10);
    expect(svg, contains('…'));
  });

  test('labels with spaces wrap onto a second line', () {
    final svg = build(QuickChartType.bar, [
      for (var i = 0; i < 8; i++) ChartPoint('Ergonomic Keyboard $i', i + 1),
    ]);
    expect(svg, contains('<tspan '));
    expect(svg, isNot(contains('rotate(-45 ')));
  });
}

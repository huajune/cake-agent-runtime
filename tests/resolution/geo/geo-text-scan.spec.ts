import { mentionsPlaceNameStandalone, scanGeoSignalsFromText } from '@resolution/geo';

/**
 * scanGeoSignalsFromText golden cases（方案 §8.4：三轮扫描编排平移，行为等价）。
 * 期望值与 Phase 0 提取层基线（tests/memory/high-confidence-facts.spec.ts）逐条对齐。
 */
describe('scanGeoSignalsFromText（三轮扫描编排）', () => {
  it.each([
    '成都你六姐',
    '成都你6姐',
    '南京大牌档',
    '广州酒家',
    '上海阿姨',
    '重庆小面',
    '兰州拉面',
  ])('品牌 %s 中的城市既不入档，也不作为邀群出处', (brand) => {
    expect(scanGeoSignalsFromText(brand).city).toBeNull();
    expect(mentionsPlaceNameStandalone(brand, brand.slice(0, 2))).toBe(false);
    const text = `想去${brand}，我在北京`;
    expect(scanGeoSignalsFromText(text).cityHits).toContainEqual({
      key: '北京',
      start: text.indexOf('北京'),
      end: text.length,
    });
    expect(
      mentionsPlaceNameStandalone(`我在${brand.slice(0, 2)}，想做${brand}`, brand.slice(0, 2)),
    ).toBe(true);
  });
  it('golden：浦东新区航头镇 → city 上海（unique_district_alias），districts 含 浦东新区+航头', () => {
    const scan = scanGeoSignalsFromText('浦东新区航头镇');
    expect(scan.city).toEqual({ value: '上海', evidence: 'unique_district_alias' });
    expect(scan.districts).toContain('浦东新区');
    expect(scan.districts).toContain('航头');
  });

  it('golden：上海浦东（直辖市开头紧接区）→ municipality_compact', () => {
    const scan = scanGeoSignalsFromText('上海浦东');
    expect(scan.city).toEqual({ value: '上海', evidence: 'municipality_compact' });
    expect(scan.districts).toEqual(['浦东']);
  });

  it('正则兜底不把否定/泛指短语当区名（09-02 生产核对：没有固定 / 也可以跑其他）', () => {
    expect(scanGeoSignalsFromText('没有固定区，都可以').districts).toEqual([]);
    // 江宁不在白名单，正则兜底吃到的两段（"我主要在江宁""也可以跑其他"）都带虚词，一律不认；
    // 宁可漏一个区，不写一个假区（LLM 轨仍可提"江宁"）。
    const scan = scanGeoSignalsFromText('我主要在江宁区、也可以跑其他区');
    expect(scan.districts).not.toContain('也可以跑其他');
    expect(scan.districts.every((district) => !/可以|其他|在/u.test(district))).toBe(true);
  });

  it('golden：我在青浦区 → unique_district_alias 推导上海', () => {
    const scan = scanGeoSignalsFromText('我在青浦区');
    expect(scan.city).toEqual({ value: '上海', evidence: 'unique_district_alias' });
    expect(scan.districts).toEqual(['青浦']);
  });

  it('沈阳批次：我在浑南区 → unique_district_alias 推导沈阳（badcase 6a671722）', () => {
    const scan = scanGeoSignalsFromText('我在浑南区');
    expect(scan.city).toEqual({ value: '沈阳', evidence: 'unique_district_alias' });
    expect(scan.districts).toContain('浑南');
  });

  it('佛山批次：高明万悦天地这边有招人吗 → 高明区带后缀才推导（badcase 6a680c63）', () => {
    // "高明"是常用词（聪明），裸词不推导；带"区"后缀才确定性映射
    expect(scanGeoSignalsFromText('你真高明').city).toBeNull();
    const scan = scanGeoSignalsFromText('我在高明区这边');
    expect(scan.city).toEqual({ value: '佛山', evidence: 'unique_district_alias' });
  });

  it('佛山批次：南海区/三水区带后缀推导，裸词不误命中（南海=海域语料）', () => {
    expect(scanGeoSignalsFromText('南海诸岛').city).toBeNull();
    expect(scanGeoSignalsFromText('我在南海区万达').city).toEqual({
      value: '佛山',
      evidence: 'unique_district_alias',
    });
  });

  it('裸名城市补录：沈阳/佛山 直接抽 city（explicit_city）', () => {
    expect(scanGeoSignalsFromText('我在沈阳找工作').city).toEqual({
      value: '沈阳',
      evidence: 'explicit_city',
    });
    expect(scanGeoSignalsFromText('佛山这边有单吗').city).toEqual({
      value: '佛山',
      evidence: 'explicit_city',
    });
  });

  it('golden：陆家嘴 → hotspot_alias 推导上海，locations 命中地标', () => {
    const scan = scanGeoSignalsFromText('我在陆家嘴上班');
    expect(scan.city).toEqual({ value: '上海', evidence: 'hotspot_alias' });
    expect(scan.locations).toEqual(['陆家嘴']);
  });

  it('golden：延吉市铁男 → 县级市白名单推导延边朝鲜族自治州', () => {
    const scan = scanGeoSignalsFromText('延吉市铁男');
    expect(scan.city).toEqual({ value: '延边朝鲜族自治州', evidence: 'unique_district_alias' });
    expect(scan.districts).toEqual(['延吉市']);
  });

  it('自我介绍中的姓名不作为地理证据，后续真实位置仍可抽取', () => {
    const scan = scanGeoSignalsFromText(
      '[图片消息]\n[引用 招聘经理：怎么称呼]\n我是黄梅\n我现在在青浦区\n[消息发送时间：2026-08-13 10:24:32]',
    );
    expect(scan.city).toEqual({ value: '上海', evidence: 'unique_district_alias' });
    expect(scan.districts).toContain('青浦');
    expect(scan.districts).not.toContain('黄梅');
  });

  it('golden：余姚市 → 区县白名单"余姚"先命中推导宁波（方案 9.2 双轨现状）', () => {
    const scan = scanGeoSignalsFromText('我在余姚市这边');
    expect(scan.city).toEqual({ value: '宁波', evidence: 'unique_district_alias' });
    expect(scan.districts).toEqual(['余姚']);
  });

  it('golden：全国显式"XX市"兜底（温岭市 → explicit_city），裸名称不触发', () => {
    expect(scanGeoSignalsFromText('我在温岭市找工作').city).toEqual({
      value: '温岭',
      evidence: 'explicit_city',
    });
    expect(scanGeoSignalsFromText('我在温岭找工作').city).toBeNull();
  });

  it('昆山市 → 县级市补录映射推导苏州市（Phase 3 补录，与延吉同构）；裸名称不触发', () => {
    expect(scanGeoSignalsFromText('我在昆山市找工作').city).toEqual({
      value: '苏州市',
      evidence: 'unique_district_alias',
    });
    expect(scanGeoSignalsFromText('我在昆山找工作').city).toBeNull();
  });

  it('golden：跨城歧义地名不推 city（万达广场/鼓楼区）', () => {
    expect(scanGeoSignalsFromText('万达广场').city).toBeNull();
    const scan = scanGeoSignalsFromText('鼓楼区附近');
    expect(scan.city).toBeNull();
    // 白名单外的区名走未覆盖段正则兜底，只标注不补 city
    expect(scan.districts).toEqual(['鼓楼']);
  });

  it('raw district 兜底剥离问候/所在前缀噪音', () => {
    const scan = scanGeoSignalsFromText('你好我在江夏区');
    expect(scan.city).toEqual({ value: '武汉', evidence: 'unique_district_alias' });
    expect(scan.districts).toContain('江夏');
  });

  it('三类命中位置信息随结果返回（供上游做紧凑表达判定）', () => {
    const scan = scanGeoSignalsFromText('上海浦东');
    expect(scan.cityHits).toEqual([{ key: '上海', start: 0, end: 2 }]);
    expect(scan.districtHits).toEqual([{ key: '浦东', start: 2, end: 4 }]);
    expect(scan.locationHits).toEqual([]);
  });

  /**
   * 通名后缀拒绝：裸词 indexOf 不得把"路/街/公园"专名里的区名字样
   * 当成行政区命中并把一个地址拆成两城。
   */
  describe('通名后缀拒绝（生产冲突样本回归）', () => {
    it('mpr 223305/223342/223354：上海位置分享含"宝安公路"，不得命中深圳宝安区', () => {
      const scan = scanGeoSignalsFromText('宝山区新顾村大家园(C区)（宝山区宝安公路）');
      expect(scan.city).toEqual({ value: '上海', evidence: 'unique_district_alias' });
      expect(scan.districts).not.toContain('宝安');
    });

    it('mpr 223843：北京位置分享含"宝山中街"，不得命中上海宝山区', () => {
      const scan = scanGeoSignalsFromText('海淀区田村阜石路93号院(宝山中街北)（海淀区宝山中街）');
      expect(scan.city).toEqual({ value: '北京', evidence: 'unique_district_alias' });
      expect(scan.districts).not.toContain('宝山');
    });

    it('mpr 225370：深圳罗湖的"洪湖公园/洪湖路"不得命中荆州洪湖', () => {
      expect(scanGeoSignalsFromText('罗湖区洪湖公园附近').city).toEqual({
        value: '深圳',
        evidence: 'unique_district_alias',
      });
      expect(scanGeoSignalsFromText('罗湖区洪湖路').districts).not.toContain('洪湖');
    });

    it('城市裸名同样收口："上海路"（南京路名）不得推导出上海', () => {
      expect(scanGeoSignalsFromText('上海路').city).toBeNull();
    });

    it('周度 case 10/8：佛山「南海桂城上海村」里的「上海」是村名，不得推导出上海', () => {
      const scan = scanGeoSignalsFromText('南海桂城上海村');
      expect(scan.city).toBeNull();
      expect(scan.districts).toEqual([]);
    });

    it('聚落通名（村/庄/屯/寨/社区）前的城市/区县字样一律不算行政区', () => {
      for (const text of ['上海村', '朝阳村', '新建村', '北京庄', '海淀屯', '宝山寨', '浦东社区']) {
        const scan = scanGeoSignalsFromText(text);
        expect({ text, city: scan.city }).toEqual({ text, city: null });
      }
    });

    it('聚落通名只拒绝被它跟随的那一个命中，真实城市/区县与地标照常推导', () => {
      expect(scanGeoSignalsFromText('佛山南海桂城上海村').city?.value).toBe('佛山');
      expect(scanGeoSignalsFromText('嘉定马陆村').city?.value).toBe('上海');
      expect(scanGeoSignalsFromText('上海市松江区新浜村').city?.value).toBe('上海');
      // 「里」不是通名：方位词「松江里面」仍是松江
      expect(scanGeoSignalsFromText('松江里面有岗吗').city?.value).toBe('上海');
    });

    it('行政后缀放行：区/街道 不是通名，裸词与"我在XX"召回不受影响', () => {
      // "街道"必须放行（街(?!道)），否则青浦街道会被误拒
      expect(scanGeoSignalsFromText('我在青浦街道').city).toEqual({
        value: '上海',
        evidence: 'unique_district_alias',
      });
      expect(scanGeoSignalsFromText('我在宝山').city).toEqual({
        value: '上海',
        evidence: 'unique_district_alias',
      });
      expect(scanGeoSignalsFromText('我在宝山区').city).toEqual({
        value: '上海',
        evidence: 'unique_district_alias',
      });
    });

    it('地标轮不开拒绝：陆家嘴/望京后接通名仍应命中', () => {
      expect(scanGeoSignalsFromText('陆家嘴广场').city).toEqual({
        value: '上海',
        evidence: 'hotspot_alias',
      });
      expect(scanGeoSignalsFromText('望京站').city).toEqual({
        value: '北京',
        evidence: 'hotspot_alias',
      });
    });

    it('地标表收紧批（2026-08-14）：通名/连锁品牌不再解析出城市', () => {
      // 三周 shadow 实证的四个泛名 + 同类不变式违反项，一律移入 DIRTY_ALIAS_EXCLUSIONS。
      // 期望是"解析不出城市"（交上游澄清），而不是"解析成别的城市"。
      for (const text of ['国贸', '五道口', '王家湾', '瑶湖', '世纪公园', '临港', '九方']) {
        expect(scanGeoSignalsFromText(text).city).toBeNull();
      }
    });
  });
});

describe('白名单外 raw district：全国区县词典替代贪婪正则（09-11）', () => {
  it('白名单命中后的残段不再被截成「区安亭」，镇名只在紧接命中的残段开头识别', () => {
    const scan = scanGeoSignalsFromText('嘉定区安亭镇');

    expect(scan.districts).toContain('嘉定');
    expect(scan.districts).toContain('安亭');
    expect(scan.districts).not.toContain('区安亭');
  });

  it('词典命中白名单外的真实区县（钟楼区），不再回吃「查查」等前缀', () => {
    const scan = scanGeoSignalsFromText('帮我查查钟楼区邹区的岗位');

    expect(scan.districts).toEqual(['钟楼']);
  });

  it('泛指/口语里的「区」不再产出 district', () => {
    for (const text of [
      '奉贤、闵行、徐汇这三个区都行',
      '本地健康证和健康证有区别吗',
      '意向工作地区：武进吾悦',
    ]) {
      const scan = scanGeoSignalsFromText(text);
      expect(scan.districts.filter((d) => /这三个|健康证|意向工作地/u.test(d))).toEqual([]);
    }
  });

  it('全国词典要求文本带后缀：裸「江宁」不触发，「江宁区」触发且不补 city', () => {
    expect(scanGeoSignalsFromText('我主要在江宁').districts).toEqual([]);
    const withSuffix = scanGeoSignalsFromText('我主要在江宁区');
    expect(withSuffix.districts).toEqual(['江宁']);
    expect(withSuffix.city).toBeNull();
  });
});
it('显式请求多城消歧时可读取全部正式市名，既有单值推导保持首个命中', () => {
  const text = '想找上饶市或者三明市的岗位';
  const ordinary = scanGeoSignalsFromText(text);
  const complete = scanGeoSignalsFromText(text, { includeAllCityHits: true });
  expect(complete.city).toEqual(ordinary.city);
  expect(complete.city?.value).toBe('上饶');
  expect(complete.cityHits.map(({ key }) => key)).toEqual(['上饶市', '三明市']);
});
